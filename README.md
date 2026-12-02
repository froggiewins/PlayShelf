# Playshelf

A website where people upload HTML games and web apps that run right on the site, or post links to projects hosted elsewhere.

## Setup

1. Create a Supabase project and run `supabase-setup.sql` in its SQL Editor.
2. In `index.html`, fill in `SUPABASE_URL` and `SUPABASE_ANON_KEY` near the top of the script.
3. In Supabase, go to Authentication > URL Configuration. Set the Site URL to this site's address and add it to the redirect URLs.
4. Sign in on the site once, then run the last line of `supabase-setup.sql` with your user ID to become a moderator.

Until the keys are filled in, the site runs in practice mode and posts stay in your own browser.

## Upgrading an existing database

If you set up the database before moderation was added, run `supabase-moderation.sql` once in the SQL Editor. New setups don't need it, because `supabase-setup.sql` already includes it.

## Moderation

Everything runs inside the database, so no AI service or API key is needed.

- **Reports:** anyone signed in can report a project or comment once, with a reason and an optional note. When enough different people report something (3 by default), it's hidden until a moderator checks it.
- **Automatic checks:** blocked words in names, titles, descriptions, tags and comments; blocked sites such as IP loggers and link shorteners; uploads that ask for passwords or contain crypto miners are refused; uploads with risky code (forms that send data elsewhere, scrambled code, redirects) wait for a moderator. Posting and commenting are rate-limited.
- **Moderators** see a Moderation button with a queue of everything that needs checking. They can approve, hide, delete, view uploaded code, and ban people (optionally deleting everything they posted). Word lists, blocked sites and settings are edited on the same page, and every action is logged.

## Paid games

Creators can charge for uploaded games without setting anything up, like on itch.io. Buyers pay through Stripe Checkout, and every sale lands in the site owner's Stripe account. For each sale:

- the site owner keeps 15% of the price
- Stripe's processing fee comes out of the creator's share
- the rest goes onto the creator's balance on Playshelf

New sales are held for 7 days in case of refunds. After that, creators can withdraw from **My shelf**. The first time they withdraw, they connect a bank account through Stripe. That's the only time a creator deals with Stripe. Buyers must buy a paid game before its file can be loaded.

Creators' unwithdrawn shares stay in the site owner's Stripe balance, so the owner shouldn't withdraw everything from Stripe. The Sales tab on the Moderation page shows how much is owed to creators.

### Setting up payments

1. **Database:** if your database was set up before December 2026, run `supabase-payments.sql` once in the SQL Editor. New setups already include it. If you ran the first version of `supabase-payments.sql`, the one that made creators connect Stripe before selling, run `supabase-payments-update.sql` instead.
2. **Stripe account:** create an account at stripe.com and finish its verification. Stripe requires the account holder to be 18 or over. Then open **Connect** in the Stripe dashboard and set up a platform that uses **Express** accounts. Creators only need this when they withdraw. Stripe can only pay creators whose bank is in the same region as your Stripe account, so a New Zealand account pays New Zealand creators.
3. **Server functions:** in Supabase, open **Edge Functions** and create three functions, pasting in the matching file from `supabase/functions`:
   - `payouts`
   - `checkout`
   - `stripe-webhook`: turn **off** "Enforce JWT verification" for this one, because Stripe signs its own requests.
4. **Webhook:** in Stripe, go to **Developers > Webhooks** and add an endpoint:
   - URL: `https://<your-project>.supabase.co/functions/v1/stripe-webhook`
   - Events: `checkout.session.completed`, `checkout.session.async_payment_succeeded` and `charge.refunded`.
5. **Secrets:** in Supabase, open **Edge Functions > Secrets** and add:
   - `STRIPE_SECRET_KEY`: your Stripe secret key. Start with the test key (`sk_test_...`).
   - `STRIPE_WEBHOOK_SECRET`: the webhook's signing secret (`whsec_...`).
   - `SITE_URL`: your site's address, such as `https://froggiewins.github.io/PlayShelf/`.
   - Optional: `PLATFORM_PERCENT` (default 15) and `CURRENCY` (default `nzd`).
6. **Test it:** while using test keys, buy a game with Stripe's test card `4242 4242 4242 4242`. When it works, swap in your live keys and live webhook secret.

Never put the Stripe secret key or the Supabase service role key in `index.html`. They only belong in Supabase's Edge Function secrets.
