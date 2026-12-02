-- Playshelf paid games.
-- If you already ran supabase-setup.sql before December 2026, paste this whole file into
-- Supabase > SQL Editor and run it once. New setups get it as part of supabase-setup.sql.
-- Money is handled by Stripe through the Edge Functions in supabase/functions. Nothing here
-- can create a purchase: only the stripe-webhook function can, after Stripe confirms payment.
-- Creators don't need Stripe to sell. They connect it only when they withdraw their earnings.

-- Stops with a clear message if an earlier update hasn't been run yet.
do $$ begin
  if to_regclass('public.projects') is null or to_regclass('public.mod_settings') is null then
    raise exception 'Run supabase-moderation.sql first, then this file.';
  end if;
end $$;

-- Price in cents. 0 means free. Paid projects must be uploads, so the file can be locked.
alter table public.projects
  add column price_cents int not null default 0
    check (price_cents = 0 or price_cents between 100 and 100000),
  add constraint paid_projects_are_uploads check (price_cents = 0 or source = 'html');

-- Each creator's Stripe account, made the first time they withdraw.
create table public.payout_accounts (
  user_id uuid primary key references auth.users(id) on delete cascade,
  stripe_account text not null unique,
  ready boolean not null default false,
  updated_at timestamptz not null default now()
);

create table public.purchases (
  id uuid primary key default gen_random_uuid(),
  project_id text references public.projects(id) on delete set null,
  project_title text not null default '',
  buyer uuid not null references auth.users(id) on delete cascade,
  seller uuid,
  currency text not null,
  amount_cents int not null,
  stripe_fee_cents int not null default 0,
  platform_cents int not null,
  seller_cents int not null,
  stripe_session text not null unique,
  stripe_charge text,
  status text not null default 'paid' check (status in ('paid', 'refunded')),
  created_at timestamptz not null default now(),
  unique (project_id, buyer)
);

alter table public.payout_accounts enable row level security;
alter table public.purchases       enable row level security;

create policy "see own payout account" on public.payout_accounts for select to authenticated
  using (user_id = auth.uid() or public.is_admin());
create policy "see own purchases and sales" on public.purchases for select to authenticated
  using (buyer = auth.uid() or seller = auth.uid() or public.is_admin());
grant select on public.payout_accounts, public.purchases to authenticated;

-- Has the signed-in person bought this project?
create function public.owns(pid text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.purchases
                 where project_id = pid and buyer = auth.uid() and status = 'paid');
$$;
grant execute on function public.owns(text) to anon, authenticated;

-- A paid game's file can only be read by its creator, moderators and people who bought it.
drop policy "read files of visible projects" on public.project_files;
create policy "read files of visible projects" on public.project_files for select
  using (exists (select 1 from public.projects p where p.id = project_id
                 and (p.price_cents = 0 or p.owner = auth.uid() or public.is_admin() or public.owns(p.id))));

-- Creators sell without any setup. Each sale adds to their balance on Playshelf. Sales are held
-- for 7 days in case of refunds, then can be withdrawn. Withdrawing is the only time a creator
-- connects Stripe. Money moves only through the payouts Edge Function.

create table public.payouts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  amount_cents int not null check (amount_cents > 0),
  currency text not null,
  stripe_transfer text,
  status text not null default 'pending' check (status in ('pending', 'sent', 'failed')),
  created_at timestamptz not null default now()
);
alter table public.payouts enable row level security;
create policy "see own payouts" on public.payouts for select to authenticated
  using (user_id = auth.uid() or public.is_admin());
grant select on public.payouts to authenticated;

-- What a creator has earned: still on hold, ready to withdraw, and already paid out.
-- A refund after a payout lowers "ready", and later sales make up the difference.
create function public.seller_balance(uid uuid)
returns table (held_cents bigint, ready_cents bigint, paid_cents bigint)
language sql stable security definer set search_path = public as $$
  with s as (
    select coalesce(sum(seller_cents) filter (where created_at <= now() - interval '7 days'), 0) as settled,
           coalesce(sum(seller_cents) filter (where created_at >  now() - interval '7 days'), 0) as held
    from public.purchases where seller = uid and status = 'paid'),
  p as (select coalesce(sum(amount_cents), 0) as paid from public.payouts
        where user_id = uid and status in ('pending', 'sent'))
  select s.held, s.settled - p.paid, p.paid from s, p;
$$;
revoke execute on function public.seller_balance(uuid) from public, anon, authenticated;

create function public.my_balance()
returns table (held_cents bigint, ready_cents bigint, paid_cents bigint)
language sql stable security definer set search_path = public as $$
  select * from public.seller_balance(auth.uid());
$$;
grant execute on function public.my_balance() to authenticated;

-- Everyone the site owes money to, for the Sales tab.
create function public.creator_balances()
returns table (user_id uuid, held_cents bigint, ready_cents bigint, paid_cents bigint)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Only moderators can see this.'; end if;
  return query select u.seller, b.* from (select distinct seller from public.purchases where seller is not null) u,
    lateral public.seller_balance(u.seller) b;
end $$;
grant execute on function public.creator_balances() to authenticated;

-- Reserves a creator's whole ready balance for one withdrawal. The lock stops two withdrawals
-- from claiming the same money. Only the payouts Edge Function (service role) can call it.
create function public.start_payout(uid uuid, cur text)
returns table (payout_id uuid, amount int)
language plpgsql security definer set search_path = public as $$
declare a bigint; pid uuid;
begin
  perform pg_advisory_xact_lock(hashtext('playshelf-payout:' || uid));
  if exists (select 1 from public.bans where user_id = uid) then
    raise exception 'Your account has been banned, so withdrawals are paused. Contact the site owner.';
  end if;
  select b.ready_cents into a from public.seller_balance(uid) b;
  if a < 100 then raise exception 'You need at least $1.00 ready to withdraw.'; end if;
  insert into public.payouts (user_id, amount_cents, currency) values (uid, a, cur) returning id into pid;
  return query select pid, a::int;
end $$;
revoke execute on function public.start_payout(uuid, text) from public, anon, authenticated;
grant execute on function public.start_payout(uuid, text) to service_role;

alter publication supabase_realtime add table public.purchases, public.payouts;
