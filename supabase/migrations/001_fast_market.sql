-- Esquema opcional para sincronización en la nube (Supabase) - Inventario Fast Market
create schema if not exists fast_market;

create table if not exists fast_market.productos (
  id bigint primary key,
  nombre text not null,
  foto text not null default '',
  fecha_caducidad date,
  stock integer,
  codigo text not null default '',
  activo boolean not null default true,
  historial jsonb not null default '[]'::jsonb,
  actualizado_en timestamptz not null default now()
);

create table if not exists fast_market.configuracion (
  id boolean primary key default true check (id),
  dias_aviso integer not null default 15 check (dias_aviso between 1 and 365),
  actualizado_en timestamptz not null default now()
);
