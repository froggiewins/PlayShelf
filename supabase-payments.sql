-- Playshelf paid games.
-- If you already ran supabase-setup.sql before December 2026, paste this whole file into
-- Supabase > SQL Editor and run it once. New setups get it as part of supabase-setup.sql.
-- Money is handled by Stripe through the Edge Functions in supabase/functions. Nothing here
-- can create a purchase: only the stripe-webhook function can, after Stripe confirms payment.

-- Price in cents. 0 means free. Paid projects must be uploads, so the file can be locked.
alter table public.projects
  add column price_cents int not null default 0
    check (price_cents = 0 or price_cents between 100 and 100000),
  add constraint paid_projects_are_uploads check (price_cents = 0 or source = 'html');

-- Each creator's Stripe account, where their share of sales is paid.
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
  stripe_transfer text,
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

-- Creators need a finished Stripe payout setup before they can charge.
create function public.guard_price() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if public.mod_system() then return new; end if;
  if new.price_cents > 0 and (tg_op = 'INSERT' or new.price_cents is distinct from old.price_cents)
     and not exists (select 1 from public.payout_accounts where user_id = new.owner and ready) then
    raise exception 'Set up payouts on your shelf before charging for a game.';
  end if;
  return new;
end $$;
create trigger guard_price before insert or update of price_cents on public.projects
for each row execute function public.guard_price();

alter publication supabase_realtime add table public.purchases;
