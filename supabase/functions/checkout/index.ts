// Starts a purchase. POST { projectId } -> { url } of a Stripe Checkout page.
// The price always comes from the database, never from the browser.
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

// ───────────── checkout ─────────────

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const missing = setupMissing(); if (missing) return missing;
  const uid = await caller(req);
  if (!uid) return reply({ error: "Sign in to buy games." }, 401);
  if (await isBanned(uid)) return reply({ error: "Your account has been banned." }, 403);
  const { projectId } = await req.json().catch(() => ({}));
  if (typeof projectId !== "string" || !/^[a-zA-Z0-9-]{1,40}$/.test(projectId)) return reply({ error: "Unknown game." }, 400);

  const { data: p } = await admin.from("projects").select("id,title,owner,price_cents,hidden,held").eq("id", projectId).maybeSingle();
  if (!p || p.hidden || p.held) return reply({ error: "That game isn't for sale right now." }, 404);
  if (p.price_cents <= 0) return reply({ error: "That game is free." }, 400);
  if (p.owner === uid) return reply({ error: "You made this game, so you can already play it." }, 400);

  const { data: had } = await admin.from("purchases").select("id").eq("project_id", p.id).eq("buyer", uid).eq("status", "paid").maybeSingle();
  if (had) return reply({ error: "You already own this game." }, 400);

  const { data: acct } = await admin.from("payout_accounts").select("stripe_account,ready").eq("user_id", p.owner).maybeSingle();
  if (!acct?.ready) return reply({ error: "This game's creator hasn't finished setting up payouts, so it can't be bought yet." }, 409);

  try {
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: [{
        quantity: 1,
        price_data: { currency: CURRENCY, unit_amount: p.price_cents, product_data: { name: p.title.slice(0, 120) } },
      }],
      metadata: { project_id: p.id, buyer: uid, seller: p.owner },
      payment_intent_data: { transfer_group: "playshelf-" + p.id, metadata: { project_id: p.id, buyer: uid } },
      success_url: SITE_URL + "#p-" + p.id,
      cancel_url: SITE_URL + "#p-" + p.id,
    });
    return reply({ url: session.url });
  } catch (e) {
    console.error(e);
    return reply({ error: "Stripe couldn't start the checkout. Try again in a moment." }, 502);
  }
});
