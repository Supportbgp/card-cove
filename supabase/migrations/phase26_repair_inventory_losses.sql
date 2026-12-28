-- Phase 26: repair for "Report lost / stolen". Run in the Supabase SQL
-- Editor (production). Re-runnable, and changes no existing data.
--
-- On 2026-12-28 production was missing two parts of
-- phase17_inventory_losses.sql, the inventory_losses table and
-- sales.refunded_at, so saving a loss failed with "Could not find the table
-- 'public.inventory_losses' in the schema cache".
--
-- Run this instead of phase17: that file's access rule would open the table
-- to any signed-in account. This one is staff-only from the start
-- (public.is_staff(), from phase18).

create table if not exists public.inventory_losses (
  id uuid primary key default gen_random_uuid(),
  sku text not null,
  name text not null default '',
  game text not null default '',
  condition text not null default '',
  qty integer not null default 1,
  cost_each numeric not null,
  loss_amount numeric not null,
  reason text not null default 'other',
  notes text not null default '',
  sale_id uuid references public.sales(id) on delete set null,
  refunded boolean not null default false,
  occurred_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index if not exists inventory_losses_occurred_at_idx on public.inventory_losses (occurred_at);

alter table public.inventory_losses enable row level security;
drop policy if exists "authenticated full access" on public.inventory_losses;
drop policy if exists "staff full access" on public.inventory_losses;
create policy "staff full access" on public.inventory_losses
  for all to authenticated
  using (public.is_staff()) with check (public.is_staff());
grant select, insert, update, delete on public.inventory_losses to authenticated;
revoke all on public.inventory_losses from anon;

alter table public.sales add column if not exists refunded_at timestamptz;
alter table public.sync_queue add column if not exists kind text not null default 'sale';

-- So the app sees the new table right away.
notify pgrst, 'reload schema';
