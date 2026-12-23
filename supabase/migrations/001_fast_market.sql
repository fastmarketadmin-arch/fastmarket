-- Ejecuta este script UNA SOLA VEZ en Supabase -> SQL Editor -> Run
create table if not exists public.fast_market_store (
  key text primary key,
  data jsonb not null,
  updated_by text not null default 'system',
  updated_at timestamptz not null default now()
);

alter table public.fast_market_store enable row level security;

grant usage on schema public to service_role;
grant all privileges on table public.fast_market_store to service_role;
notify pgrst, 'reload schema';
