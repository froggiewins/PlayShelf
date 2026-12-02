// Lets a creator withdraw their earnings. They connect a Stripe account the first time.
// POST { action: "setup" }      -> { url } to Stripe's onboarding pages
// POST { action: "status" }     -> { ready } after checking with Stripe
// POST { action: "withdraw" }   -> { sent } after moving their whole ready balance to their Stripe account
// POST { action: "dashboard" }  -> { url } to the creator's Stripe Express dashboard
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

// ───────────── payouts ─────────────

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const missing = setupMissing(); if (missing) return missing;
  const uid = await caller(req);
  if (!uid) return reply({ error: "Sign in first." }, 401);
  if (await isBanned(uid)) return reply({ error: "Your account has been banned." }, 403);
  const { action } = await req.json().catch(() => ({}));

  try {
    let { data: acct } = await admin.from("payout_accounts").select("*").eq("user_id", uid).maybeSingle();

    if (action === "setup") {
      if (!acct) {
        const a = await stripe.accounts.create({
          type: "express",
          capabilities: { transfers: { requested: true } },
          metadata: { playshelf_user: uid },
        });
        const { data, error } = await admin.from("payout_accounts")
          .insert({ user_id: uid, stripe_account: a.id }).select().single();
        if (error) throw error;
        acct = data;
      }
      const link = await stripe.accountLinks.create({
        account: acct.stripe_account,
        type: "account_onboarding",
        refresh_url: SITE_URL + "#shelf",
        return_url: SITE_URL + "#shelf",
      });
      return reply({ url: link.url });
    }

    if (!acct) return reply({ ready: false, connected: false });

    if (action === "status") {
      const a = await stripe.accounts.retrieve(acct.stripe_account);
      const ready = !!(a.charges_enabled || a.capabilities?.transfers === "active") && !!a.payouts_enabled;
      await admin.from("payout_accounts").update({ ready, updated_at: new Date().toISOString() }).eq("user_id", uid);
      return reply({ ready, connected: true });
    }

    if (action === "withdraw") {
      if (!acct.ready) return reply({ error: "Finish connecting Stripe before withdrawing." }, 409);
      const { data: rows, error } = await admin.rpc("start_payout", { uid, cur: CURRENCY });
      if (error) return reply({ error: error.message }, 400);
      const { payout_id, amount } = rows[0];
      try {
        const t = await stripe.transfers.create({
          amount, currency: CURRENCY, destination: acct.stripe_account, metadata: { payout: payout_id, playshelf_user: uid },
        }, { idempotencyKey: "playshelf-payout-" + payout_id });
        await admin.from("payouts").update({ status: "sent", stripe_transfer: t.id }).eq("id", payout_id);
        return reply({ sent: amount });
      } catch (e) {
        console.error(e);
        await admin.from("payouts").update({ status: "failed" }).eq("id", payout_id);
        const low = (e as { code?: string })?.code === "balance_insufficient";
        return reply({ error: low ? "The site's Stripe balance can't cover this yet, usually because recent payments are still arriving. Try again in a few days." : "Stripe couldn't send the money. Nothing was taken from your balance. Try again later." }, 502);
      }
    }

    if (action === "dashboard") {
      const l = await stripe.accounts.createLoginLink(acct.stripe_account);
      return reply({ url: l.url });
    }

    return reply({ error: "Unknown action." }, 400);
  } catch (e) {
    console.error(e);
    return reply({ error: "Stripe couldn't be reached. Try again in a moment." }, 502);
  }
});
