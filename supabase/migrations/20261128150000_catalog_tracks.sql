-- Unified full-track catalog (SoundCloud-first). UI only shows ready rows.
create extension if not exists pg_trgm;

create table if not exists public.catalog_tracks (
  id uuid primary key default gen_random_uuid(),
  play_id text not null,
  source text not null,
  source_id text not null,
  source_url text not null default '',
  title text not null,
  artist text not null default '',
  cover_url text not null default '',
  duration integer,
  ready boolean not null default false,
  score real,
  indexed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint catalog_tracks_play_id_unique unique (play_id),
  constraint catalog_tracks_source_unique unique (source, source_id)
);

create index if not exists catalog_tracks_ready_indexed_idx
  on public.catalog_tracks (ready, indexed_at desc nulls last);

create index if not exists catalog_tracks_title_trgm_idx
  on public.catalog_tracks using gin (title gin_trgm_ops);

create index if not exists catalog_tracks_artist_trgm_idx
  on public.catalog_tracks using gin (artist gin_trgm_ops);

alter table public.catalog_tracks enable row level security;

-- Browser never talks to Supabase; service role only. Deny client access.
drop policy if exists catalog_tracks_no_client on public.catalog_tracks;
create policy catalog_tracks_no_client
  on public.catalog_tracks
  for all
  using (false)
  with check (false);
