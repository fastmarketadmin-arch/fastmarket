-- Ejecuta este script UNA SOLA VEZ en Supabase -> SQL Editor -> Run
create table if not exists public.fast_market_store (
  key text primary key,
  data jsonb not null,
  updated_by text not null default 'system',
  updated_at timestamptz not null default now()
);

-- Bloquea acceso directo desde navegadores; solo el servidor de Vercel (service_role) puede leer/escribir
alter table public.fast_market_store enable row level security;
