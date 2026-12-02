-- Playshelf security update (December 2026).
-- If your database was set up before this file existed, run it once in Supabase > SQL Editor,
-- after supabase-moderation.sql and supabase-payments.sql. New setups get it in supabase-setup.sql.

-- Stops with a clear message if an earlier update hasn't been run yet.
do $$ begin
  if to_regclass('public.mod_settings') is null or to_regclass('public.purchases') is null then
    raise exception 'Run supabase-moderation.sql and supabase-payments.sql first (in that order), then this file.';
  end if;
end $$;

-- ───────────── Timestamps and IDs can't be faked ─────────────
-- Without this, someone could post comments or reports dated in the past to dodge the rate limits.

create or replace function public.guard_project_id() returns trigger
language plpgsql as $$
begin
  new.id := old.id;
  return new;
end $$;
create trigger guard_project_id before update on public.projects
for each row execute function public.guard_project_id();

create or replace function public.guard_new_comment() returns trigger
language plpgsql security definer set search_path = public as $$
declare s public.mod_settings;
begin
  new.hidden := false;
  new.created_at := now();
  if public.is_admin() then return new; end if;
  if public.is_banned() then raise exception 'Your account has been banned from commenting.'; end if;
  if not exists (select 1 from public.projects where id = new.project_id
                 and ((not hidden and not held) or owner = auth.uid())) then
    raise exception 'You can''t comment on that project right now.';
  end if;
  perform public.mod_check_text(new.body);
  if public.find_blocked_domain(new.body) is not null then
    raise exception 'That comment links to a site that isn''t allowed here.';
  end if;
  select * into s from public.mod_settings where id = 1;
  if (select count(*) from public.comments where author = auth.uid()
      and created_at > now() - interval '5 minutes') >= s.comments_per_5_min then
    raise exception 'You''re commenting very fast. Wait a few minutes and try again.';
  end if;
  if exists (select 1 from public.comments where author = auth.uid()
             and lower(body) = lower(new.body) and created_at > now() - interval '1 hour') then
    raise exception 'You already posted that comment.';
  end if;
  return new;
end $$;

create or replace function public.guard_new_report() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.created_at := now();
  new.status := 'open';
  return new;
end $$;
create trigger guard_new_report before insert on public.reports
for each row execute function public.guard_new_report();

-- ───────────── Uploads can't fill up the database ─────────────
-- Each person can store up to 25 MB of uploads, and uploads stop when the database
-- reaches 450 MB (the free plan's limit is 500 MB), so the site never runs out of room.

create or replace function public.guard_file() returns trigger
language plpgsql security definer set search_path = public as $$
declare r text; s public.mod_settings; used bigint; owner_id uuid;
begin
  if public.is_admin() then return new; end if;
  if public.is_banned() then raise exception 'Your account has been banned from posting.'; end if;
  select owner into owner_id from public.projects where id = new.project_id;
  select coalesce(sum(octet_length(f.html)), 0) into used
    from public.project_files f join public.projects p on p.id = f.project_id
    where p.owner = owner_id and f.project_id <> new.project_id;
  if used + octet_length(new.html) > 25000000 then
    raise exception 'You''ve used your 25 MB of uploads. Delete an old project to make room.';
  end if;
  if pg_database_size(current_database()) > 450000000 then
    raise exception 'Playshelf is full right now, so new uploads are paused. Try again later.';
  end if;
  r := public.scan_html(new.html);
  if r like 'block: %' then
    raise exception '%', substr(r, 8);
  end if;
  select * into s from public.mod_settings where id = 1;
  if r is null and s.review_all_uploads then
    r := 'review: Every upload is checked by a moderator before it goes live.';
  end if;
  if r is not null then
    perform set_config('playshelf.system', 'on', true);
    update public.projects set held = true, held_reason = substr(r, 9) where id = new.project_id;
    perform set_config('playshelf.system', 'off', true);
  end if;
  return new;
end $$;

-- ───────────── Open counts can't be inflated ─────────────
-- Each signed-in person counts once per project per day. Signed-out visits don't count.

create table public.play_views (
  project_id text not null references public.projects(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  day date not null default current_date,
  primary key (project_id, user_id, day)
);
alter table public.play_views enable row level security;

create or replace function public.bump_play(pid text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then return; end if;
  insert into public.play_views (project_id, user_id) select id, auth.uid() from public.projects where id = pid
    on conflict do nothing;
  if found then
    insert into public.plays (project_id, count) values (pid, 1)
      on conflict (project_id) do update set count = public.plays.count + 1;
  end if;
end $$;
revoke execute on function public.bump_play(text) from public, anon;
grant execute on function public.bump_play(text) to authenticated;

-- ───────────── Names can't be used to impersonate ─────────────
-- Names are unique (ignoring capitals and spaces), and words like "admin" or "Playshelf"
-- are reserved for moderators.

update public.profiles p set name = left(p.name, 25) || ' ' || substr(p.id::text, 1, 4)
where exists (select 1 from public.profiles q
              where lower(replace(q.name, ' ', '')) = lower(replace(p.name, ' ', '')) and q.id < p.id);
create unique index profiles_name_unique on public.profiles (lower(replace(name, ' ', '')));

create or replace function public.guard_profile() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  new.name := btrim(regexp_replace(new.name, '\s+', ' ', 'g'));
  if public.is_admin() then return new; end if;
  if public.is_banned() then raise exception 'Your account has been banned.'; end if;
  perform public.mod_check_text(new.name);
  if public.mod_normalize(new.name) ~ '\m(admin|admins|administrator|moderator|moderators|mod|mods|staff|official|support|system|owner)\M'
     or public.mod_normalize(replace(new.name, ' ', '')) ~ '(playshelf|^admin|^moderator)' then
    raise exception 'That name is reserved. Pick a different one.';
  end if;
  if exists (select 1 from public.profiles where id <> new.id
             and lower(replace(name, ' ', '')) = lower(replace(new.name, ' ', ''))) then
    raise exception 'Someone already uses that name. Pick a different one.';
  end if;
  return new;
end $$;

-- ───────────── Payments ─────────────
-- A refunded buyer can buy again, and the webhook refunds a second payment for a game
-- someone already owns (for example from two checkout tabs).
alter table public.purchases drop constraint purchases_project_id_buyer_key;
create unique index purchases_one_paid on public.purchases (project_id, buyer) where status = 'paid';
alter table public.purchases drop constraint purchases_status_check;
alter table public.purchases add constraint purchases_status_check check (status in ('paid', 'refunded', 'disputed'));
