// Stripe calls this after a payment, refund or account change. It is the only thing that can
// record a purchase. It works out the split and adds the creator's share to their balance:
//   your cut      = PLATFORM_PERCENT of the price
//   Stripe's fee  = whatever Stripe charged for this payment
//   creator's cut = price - your cut - Stripe's fee
// The money stays in your Stripe account until the creator withdraws it (see the payouts function).
// Turn OFF "Enforce JWT verification" for this function, because Stripe signs its own requests.
// This file is self-contained so it can be pasted into the Supabase dashboard editor.

import Stripe from "npm:stripe@17.7.0";
import { createClient } from "npm:@supabase/supabase-js@2.118.0";

// Secrets you set in Supabase > Edge Functions > Secrets.
export const STRIPE_SECRET_KEY = Deno.env.get("STRIPE_SECRET_KEY") ?? "";
export const STRIPE_WEBHOOK_SECRET = Deno.env.get("STRIPE_WEBHOOK_SECRET") ?? "";
export const SITE_URL = (Deno.env.get("SITE_URL") ?? "https://froggiewins.github.io/PlayShelf/").replace(/\/?$/, "/");
export const CURRENCY = (Deno.env.get("CURRENCY") ?? "nzd").toLowerCase();
// Your share of every sale, as a percentage of the price. Stripe's own fee comes out of the creator's share.
export const PLATFORM_PERCENT = Number(Deno.env.get("PLATFORM_PERCENT") ?? "15");

export const stripe = new Stripe(STRIPE_SECRET_KEY, { httpClient: Stripe.createFetchHttpClient() });

// Full access, used only after checks. Supabase provides these two automatically.
export const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});

const origin = new URL(SITE_URL).origin;
export const cors = {
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Vary": "Origin",
};

export function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });
}

// Works out who is calling from their sign-in token. Returns null if they aren't signed in.
export async function caller(req: Request): Promise<string | null> {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  return error || !data.user ? null : data.user.id;
}

export async function isBanned(uid: string) {
  const { data } = await admin.from("bans").select("user_id").eq("user_id", uid).maybeSingle();
  return !!data;
}

export function setupMissing() {
  return !STRIPE_SECRET_KEY ? reply({ error: "Payments aren't set up on this site yet." }, 503) : null;
}

// ───────────── stripe-webhook ─────────────

const cryptoProvider = Stripe.createSubtleCryptoProvider();

Deno.serve(async (req) => {
  const sig = req.headers.get("Stripe-Signature");
  const body = await req.text();
  let event: Stripe.Event;
  try {
    event = await stripe.webhooks.constructEventAsync(body, sig!, STRIPE_WEBHOOK_SECRET, undefined, cryptoProvider);
  } catch {
    return new Response("Bad signature", { status: 400 });
  }

  try {
    if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
      const s = event.data.object as Stripe.Checkout.Session;
      if (s.payment_status === "paid") await recordSale(s);
    } else if (event.type === "charge.refunded") {
      await recordRefund(event.data.object as Stripe.Charge);
    } else if (event.type === "charge.dispute.created") {
      // A chargeback: the buyer loses the game and the creator's share comes off their balance.
      const d = event.data.object as Stripe.Dispute;
      await admin.from("purchases").update({ status: "disputed" }).eq("stripe_charge", d.charge as string).eq("status", "paid");
    } else if (event.type === "charge.dispute.closed") {
      const d = event.data.object as Stripe.Dispute;
      if (d.status === "won") await admin.from("purchases").update({ status: "paid" }).eq("stripe_charge", d.charge as string).eq("status", "disputed");
    } else if (event.type === "account.updated") {
      const a = event.data.object as Stripe.Account;
      const ready = !!(a.charges_enabled || a.capabilities?.transfers === "active") && !!a.payouts_enabled;
      await admin.from("payout_accounts").update({ ready, updated_at: new Date().toISOString() }).eq("stripe_account", a.id);
    }
    return new Response(JSON.stringify({ received: true }), { headers: { "Content-Type": "application/json" } });
  } catch (e) {
    console.error(e);
    // A 500 makes Stripe retry later. Every step below is safe to repeat.
    return new Response("Error", { status: 500 });
  }
});

async function recordSale(s: Stripe.Checkout.Session) {
  const { project_id, buyer, seller } = s.metadata ?? {};
  if (!project_id || !buyer || !seller) throw new Error("Session " + s.id + " is missing metadata");

  const pi = await stripe.paymentIntents.retrieve(s.payment_intent as string, { expand: ["latest_charge.balance_transaction"] });
  const charge = pi.latest_charge as Stripe.Charge;
  const bt = charge.balance_transaction as Stripe.BalanceTransaction;
  const amount = s.amount_total ?? 0;
  const fee = bt?.fee ?? 0;
  const platform = Math.round(amount * PLATFORM_PERCENT / 100);
  const share = Math.max(0, amount - platform - fee);

  // Already bought (for example from a second checkout tab)? Give this payment back instead.
  const { data: owned } = await admin.from("purchases").select("stripe_session")
    .eq("project_id", project_id).eq("buyer", buyer).eq("status", "paid").maybeSingle();
  if (owned && owned.stripe_session !== s.id) return refundDuplicate(pi.id);

  const { data: p } = await admin.from("projects").select("title").eq("id", project_id).maybeSingle();
  const { error } = await admin.from("purchases").upsert({
    project_id, project_title: p?.title ?? "", buyer, seller, currency: s.currency ?? "nzd",
    amount_cents: amount, stripe_fee_cents: fee, platform_cents: platform, seller_cents: share,
    stripe_session: s.id, stripe_charge: charge.id,
  }, { onConflict: "stripe_session", ignoreDuplicates: true });
  if (error?.code === "23505") return refundDuplicate(pi.id); // two payments landed at the same moment
  if (error) throw error;
}

async function refundDuplicate(paymentIntent: string) {
  await stripe.refunds.create({ payment_intent: paymentIntent, reason: "duplicate" }, { idempotencyKey: "playshelf-dup-" + paymentIntent });
}

async function recordRefund(c: Stripe.Charge) {
  if (!c.refunded) return; // Only a full refund takes the game back.
  // The creator's share comes off their balance. If it was already withdrawn, later sales make it up.
  await admin.from("purchases").update({ status: "refunded" }).eq("stripe_charge", c.id).eq("status", "paid");
}
