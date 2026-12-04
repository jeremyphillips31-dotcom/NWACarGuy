-- nwacarguy.com — reconcile migration (2026-12-03)
-- =================================================
-- Run this in the Supabase SQL editor for project iiqavkzkfshellimwpmj.
-- It brings the LIVE project in line with the code in this repo:
--   * vehicles gains a `store` column (the live table never had one;
--     the importer tags every vehicle with its Lewis store).
--   * New tables: leads, customers, follow_ups.
--   * RLS: the public site may read only active vehicles and may only
--     INSERT leads. customers / follow_ups get RLS with no public
--     policies at all — service-role / dashboard access only.
--
-- The live vehicles table already exists (30 columns, 600 June rows) —
-- nothing here recreates or alters its existing columns. The old
-- supabase/schema.sql in this repo describes the abandoned June design
-- (stock / active / image_url / source_url) and is superseded by the
-- live schema plus this migration.
--
-- Safe to re-run: column/table adds are IF NOT EXISTS and policies are
-- dropped before being recreated.

-- ---------------------------------------------------------------- vehicles
alter table public.vehicles add column if not exists store text;

create index if not exists vehicles_store_idx on public.vehicles (store);
create index if not exists vehicles_is_active_idx on public.vehicles (is_active);

alter table public.vehicles enable row level security;

drop policy if exists "Public can read active vehicles" on public.vehicles;
create policy "Public can read active vehicles"
  on public.vehicles for select
  to anon
  using (is_active = true);

-- ------------------------------------------------------------------- leads
-- One row per website lead. The trade-in widget writes source =
-- 'trade-widget' and packs the trade details into `message` until the
-- Worker/Twilio/Resend alert wiring lands.
create table if not exists public.leads (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  name text,
  phone text,
  email text,
  vehicle_vin text,
  stock_number text,
  message text,
  source text,
  intent text,
  text_consent boolean not null default false,
  status text not null default 'new'
);

create index if not exists leads_created_at_idx on public.leads (created_at desc);

alter table public.leads enable row level security;

-- Public (anon) may create leads and nothing else: no select, no update,
-- no delete policy exists, so the website can drop a lead in but can
-- never read the list back.
drop policy if exists "Public can create leads" on public.leads;
create policy "Public can create leads"
  on public.leads for insert
  to anon
  with check (true);

-- --------------------------------------------------------------- customers
-- Jeremy's own sold book — seeded later from his eLeads/Tekion records.
create table if not exists public.customers (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  name text,
  email text,
  phone text,
  vehicle_bought text,
  vin text,
  sale_date date,
  store text,
  notes text,
  email_opt_in boolean not null default false
);

alter table public.customers enable row level security;
-- No policies on purpose: no public access. Jeremy reads/writes via the
-- Supabase dashboard or the service role only.

-- -------------------------------------------------------------- follow_ups
-- Touchpoint log + next-due scheduling for the follow-up system.
-- A follow-up hangs off a customer, or (before a sale) off a lead.
create table if not exists public.follow_ups (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  customer_id uuid references public.customers (id) on delete cascade,
  lead_id uuid references public.leads (id) on delete set null,
  type text,
  due_date date,
  status text not null default 'pending',
  notes text,
  completed_at timestamptz
);

create index if not exists follow_ups_due_date_idx on public.follow_ups (due_date);
create index if not exists follow_ups_customer_idx on public.follow_ups (customer_id);
create index if not exists follow_ups_lead_idx on public.follow_ups (lead_id);

alter table public.follow_ups enable row level security;
-- No policies on purpose: no public access (same as customers).
