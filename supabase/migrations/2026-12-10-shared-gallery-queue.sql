-- Shared collector gallery queue (2026-12-10).
-- Run once in the Supabase SQL editor. Safe to run more than once.
-- Adds only nullable lease/attempt state to vehicles; no inventory,
-- photo, lead, or customer data is changed or removed. The Worker uses
-- the service role for queue operations, so no new public policy is needed.

alter table public.vehicles
  add column if not exists gallery_claimed_by text,
  add column if not exists gallery_claim_expires_at timestamptz,
  add column if not exists gallery_attempted_at timestamptz;

create index if not exists vehicles_gallery_queue_idx
  on public.vehicles (is_active, gallery_claim_expires_at, gallery_attempted_at);
