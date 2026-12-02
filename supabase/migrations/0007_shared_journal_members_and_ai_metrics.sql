-- ==============================================================================
-- MinBook Invite-Only Shared Journal Members + AI Chart Metrics Migration
-- ==============================================================================

-- 1. Member directory for invite-only platform users
create table if not exists public.journal_members (
  user_id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null,
  created_at timestamptz not null default now()
);

alter table public.journal_members enable row level security;

drop policy if exists "Authenticated members can view member directory" on public.journal_members;
create policy "Authenticated members can view member directory"
  on public.journal_members for select
  to authenticated
  using (true);

drop policy if exists "Users can insert own member profile" on public.journal_members;
create policy "Users can insert own member profile"
  on public.journal_members for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "Users can update own member profile" on public.journal_members;
create policy "Users can update own member profile"
  on public.journal_members for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

-- Backfill existing authenticated users cleanly
insert into public.journal_members (user_id, display_name)
select
  u.id,
  coalesce(
    nullif(trim(u.raw_user_meta_data ->> 'display_name'), ''),
    nullif(split_part(coalesce(u.email, ''), '@', 1), ''),
    left(u.id::text, 8)
  )
from auth.users u
on conflict (user_id) do nothing;

-- Auto-populate member profile for future invited signups
create or replace function public.handle_new_auth_user_member()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.journal_members (user_id, display_name)
  values (
    new.id,
    coalesce(
      nullif(trim(new.raw_user_meta_data ->> 'display_name'), ''),
      nullif(split_part(coalesce(new.email, ''), '@', 1), ''),
      left(new.id::text, 8)
    )
  )
  on conflict (user_id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created_journal_member on auth.users;
create trigger on_auth_user_created_journal_member
  after insert on auth.users
  for each row execute function public.handle_new_auth_user_member();

-- 2. Shared invite-only READ access across platform members for journal_trades & journal-screenshots
--    (INSERT / UPDATE / DELETE remain strictly owner-only)
drop policy if exists "Users can view own trades" on public.journal_trades;
drop policy if exists "Platform members can view shared journal trades" on public.journal_trades;
create policy "Platform members can view shared journal trades"
  on public.journal_trades for select
  to authenticated
  using (true);

drop policy if exists "Users can view their own journal screenshots" on storage.objects;
drop policy if exists "Platform members can view shared journal screenshots" on storage.objects;
create policy "Platform members can view shared journal screenshots"
  on storage.objects for select
  to authenticated
  using (bucket_id = 'journal-screenshots');

-- 3. Controlled RPC for saving extracted AI chart metrics onto a journal entry
--    Allows authenticated members clicking an un-analyzed shared entry to cache AI metrics
--    without opening arbitrary UPDATE/DELETE permissions on another user's row.
create or replace function public.save_journal_ai_metrics(
  p_trade_id uuid,
  p_direction text default null,
  p_entry_time_et text default null,
  p_entry_price numeric default null,
  p_stop_price numeric default null,
  p_stop_pts numeric default null,
  p_target_price numeric default null,
  p_tp1_pts numeric default null,
  p_ai_coaching_json jsonb default null,
  p_pnl_usd numeric default null,
  p_overlay_color text default null
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'Unauthorized';
  end if;

  update public.journal_trades
  set
    direction = case
      when p_direction in ('LONG', 'SHORT') then p_direction
      else direction
    end,
    entry_time_et = case
      when coalesce(p_entry_time_et, '') <> '' then p_entry_time_et
      else entry_time_et
    end,
    entry_price = case
      when p_entry_price is not null and p_entry_price > 0 then p_entry_price
      else entry_price
    end,
    stop_price = case
      when p_stop_price is not null and p_stop_price > 0 then p_stop_price
      else stop_price
    end,
    stop_pts = coalesce(p_stop_pts, stop_pts),
    target_price = case
      when p_target_price is not null and p_target_price > 0 then p_target_price
      else target_price
    end,
    tp1_pts = coalesce(p_tp1_pts, tp1_pts),
    ai_coaching_json = coalesce(p_ai_coaching_json, ai_coaching_json),
    pnl_usd = case
      when auth.uid() = user_id and p_pnl_usd is not null then p_pnl_usd
      else pnl_usd
    end,
    actual_pnl_dollars = case
      when auth.uid() = user_id and p_pnl_usd is not null then p_pnl_usd
      else actual_pnl_dollars
    end,
    stopped_out = case
      when auth.uid() = user_id and p_pnl_usd is not null then p_pnl_usd < 0
      else stopped_out
    end,
    overlay_color = case
      when auth.uid() = user_id and p_overlay_color in ('GREEN', 'RED', 'UNKNOWN') then p_overlay_color
      else overlay_color
    end
  where id = p_trade_id;
end;
$$;

revoke all on function public.save_journal_ai_metrics(uuid, text, text, numeric, numeric, numeric, numeric, numeric, jsonb, numeric, text) from public;
grant execute on function public.save_journal_ai_metrics(uuid, text, text, numeric, numeric, numeric, numeric, numeric, jsonb, numeric, text) to authenticated;
