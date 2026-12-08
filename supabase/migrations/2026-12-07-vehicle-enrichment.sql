-- Vehicle enrichment columns for on-site detail pages + faceted search.
-- Run in the Supabase SQL editor (project iiqavkzkfshellimwpmj).
-- Safe to run more than once: every column uses IF NOT EXISTS.
-- The importer fills these gradually from each vehicle's dealer detail page;
-- the site renders whatever is present and hides the rest.

alter table public.vehicles
  add column if not exists photos jsonb,
  add column if not exists exterior_color text,
  add column if not exists interior_color text,
  add column if not exists engine text,
  add column if not exists transmission text,
  add column if not exists drivetrain text,
  add column if not exists body_style text,
  add column if not exists mpg_city integer,
  add column if not exists mpg_hwy integer,
  add column if not exists features jsonb,
  add column if not exists enriched_at timestamptz;
