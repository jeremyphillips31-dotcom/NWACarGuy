-- nwacarguy.com — trade photo storage bucket (2026-12-07)
-- =========================================================
-- Run this in the Supabase SQL editor for project iiqavkzkfshellimwpmj.
--
-- Creates the private `trade-photos` storage bucket used by the guided
-- trade-in photo flow (site route #/trade/photos). The website's anon
-- key may INSERT (and update, for retakes/upserts) objects in this
-- bucket and nothing else: no public reads, no deletes. Jeremy reviews
-- photos from the Supabase dashboard (service role) or via signed URLs.
--
-- Until this migration runs, uploads from the site fail with
-- "Bucket not found" and the photo flow falls back to submitting the
-- lead with photo metadata only (shot list, dimensions, quality flags).

insert into storage.buckets (id, name, public)
values ('trade-photos', 'trade-photos', false)
on conflict (id) do nothing;

-- Public (anon) can upload trade photos into this bucket only.
drop policy if exists "Public can upload trade photos" on storage.objects;
create policy "Public can upload trade photos"
  on storage.objects for insert
  to anon
  with check (bucket_id = 'trade-photos');

-- Retakes re-upload the same path with upsert, which needs UPDATE too.
drop policy if exists "Public can replace trade photos" on storage.objects;
create policy "Public can replace trade photos"
  on storage.objects for update
  to anon
  using (bucket_id = 'trade-photos')
  with check (bucket_id = 'trade-photos');

-- Deliberately NO select/delete policy for anon: the bucket is private
-- and write-only from the public site.
