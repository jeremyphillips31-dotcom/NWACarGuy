create table if not exists public.vehicles (
  id bigserial primary key,
  vin text unique,
  stock text,
  condition text,
  year integer,
  make text,
  model text,
  trim text,
  price integer,
  mileage integer,
  exterior_color text,
  interior_color text,
  drivetrain text,
  transmission text,
  body_style text,
  store text,
  image_url text,
  source_url text,
  active boolean default true,
  raw jsonb,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

create table if not exists public.leads (
  id bigserial primary key,
  vehicle_vin text,
  name text,
  phone text,
  email text,
  message text,
  created_at timestamptz default now()
);

alter table public.vehicles enable row level security;
alter table public.leads enable row level security;

create policy "Public can read active vehicles"
on public.vehicles for select
to anon
using (active = true);

create policy "Public can create leads"
on public.leads for insert
to anon
with check (true);
