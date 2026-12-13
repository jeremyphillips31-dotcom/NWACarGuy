-- nwacarguy.com — anonymous site usage events (2026-12-12)
-- ==========================================================
-- Run this in the Supabase SQL editor for project iiqavkzkfshellimwpmj.
-- Safe to re-run: the table and indexes are IF NOT EXISTS and the
-- policy is dropped before being recreated.
--
-- One row per anonymous usage event recorded by the public site:
-- vehicle detail views plus call/text button taps. Events carry no
-- names, phone numbers, email addresses, or other contact details.
-- The public (anon) role may only INSERT events. It cannot read,
-- update, or delete them; reports are produced by the Worker with
-- the service role.

create table if not exists public.site_events (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  event_type text not null,
  stock_number text,
  vin text,
  vehicle_title text,
  page text,
  referrer text,
  session_id text
);

create index if not exists site_events_created_at_idx
  on public.site_events (created_at desc);

create index if not exists site_events_type_stock_idx
  on public.site_events (event_type, stock_number);

alter table public.site_events enable row level security;

-- Public (anon) may create site events and nothing else: no select,
-- no update, and no delete policy exists.
drop policy if exists "Public can create site events" on public.site_events;
create policy "Public can create site events"
  on public.site_events for insert
  to anon
  with check (true);
