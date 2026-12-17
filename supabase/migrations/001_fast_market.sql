-- Esquema completo Inventario Fast Market (Productos, Usuarios, Proveedores y Permisos)
create schema if not exists fast_market;

create table if not exists fast_market.usuarios (
  username text primary key check (username ~ '^[a-z0-9_.-]{2,32}$'),
  display_name text not null,
  empresa text not null default '',
  role text not null default 'proveedor' check (role in ('admin', 'proveedor', 'encargado', 'lectura')),
  enabled boolean not null default true,
  salt text not null,
  password_hash text not null,
  permissions jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table if not exists fast_market.productos (
  id bigint primary key,
  nombre text not null,
  foto text not null default '',
  fecha_caducidad date,
  stock integer,
  codigo text not null default '',
  proveedor text not null default '',
  creado_por text not null default 'admin',
  activo boolean not null default true,
  historial jsonb not null default '[]'::jsonb,
  actualizado_en timestamptz not null default now()
);

create table if not exists fast_market.configuracion (
  id boolean primary key default true check (id),
  dias_aviso integer not null default 15 check (dias_aviso between 1 and 365),
  actualizado_en timestamptz not null default now()
);
