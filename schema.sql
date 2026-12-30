-- =============================================================================
-- REGISTRE DES BOURSES — SCHÉMA SUPABASE SÉCURISÉ
-- Aligné sur les colonnes réelles de public.scholarship_registrations :
--   id, nom, prenoms, device_id, created_at
--
-- À exécuter dans Supabase > SQL Editor (onglet "Run").
-- Script idempotent (ne supprime aucune donnée existante).
-- =============================================================================

create extension if not exists pgcrypto;

-- 1) Table principale (si elle n'existe pas déjà)
create table if not exists public.scholarship_registrations (
  id uuid primary key default gen_random_uuid(),
  nom text not null,
  prenoms text not null,
  device_id text not null unique,
  created_at timestamptz not null default now()
);

-- Contraintes de validation sur les colonnes nom, prenoms et device_id
do $$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'chk_nom_len'
  ) then
    alter table public.scholarship_registrations
      add constraint chk_nom_len check (char_length(btrim(nom)) between 2 and 80);
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'chk_prenoms_len'
  ) then
    alter table public.scholarship_registrations
      add constraint chk_prenoms_len check (char_length(btrim(prenoms)) between 2 and 120);
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'chk_nom_chars'
  ) then
    alter table public.scholarship_registrations
      add constraint chk_nom_chars check (nom ~ '^[[:alpha:]À-ÖØ-öø-ÿ''’ .-]+$' and nom !~ '[<>]');
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'chk_prenoms_chars'
  ) then
    alter table public.scholarship_registrations
      add constraint chk_prenoms_chars check (prenoms ~ '^[[:alpha:]À-ÖØ-öø-ÿ''’ .-]+$' and prenoms !~ '[<>]');
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'chk_device_id_uuid_v4'
  ) then
    alter table public.scholarship_registrations
      add constraint chk_device_id_uuid_v4
      check (device_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$');
  end if;
end $$;

create index if not exists idx_scholarship_registrations_created_at
  on public.scholarship_registrations (created_at asc);

-- 2) Normalisation côté base et protection des métadonnées serveur
create or replace function public.normalize_scholarship_registration()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.id := gen_random_uuid();
  new.created_at := now();
  new.nom := btrim(regexp_replace(new.nom, '\s+', ' ', 'g'));
  new.prenoms := btrim(regexp_replace(new.prenoms, '\s+', ' ', 'g'));
  new.device_id := lower(btrim(new.device_id));
  return new;
end;
$$;

drop trigger if exists trg_normalize_scholarship_registration on public.scholarship_registrations;
create trigger trg_normalize_scholarship_registration
  before insert on public.scholarship_registrations
  for each row
  execute function public.normalize_scholarship_registration();

-- 3) Table des administrateurs autorisés
create table if not exists public.registre_admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

-- 4) Table technique interne de limitation de débit (utilisée par l'Edge Function)
create table if not exists public.submission_attempts (
  id bigint generated always as identity primary key,
  ip_hash text not null check (char_length(ip_hash) = 64),
  outcome text not null check (outcome in ('accepted', 'duplicate', 'blocked', 'invalid')),
  attempted_at timestamptz not null default now()
);

create index if not exists idx_submission_attempts_ip_time
  on public.submission_attempts (ip_hash, attempted_at desc);

-- 5) Activation Row Level Security (RLS)
alter table public.scholarship_registrations enable row level security;
alter table public.registre_admins enable row level security;
alter table public.submission_attempts enable row level security;

-- 6) Fonction sécurisée de vérification administrateur
create or replace function public.is_registre_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.registre_admins a
    where a.user_id = (select auth.uid())
  );
$$;

revoke all on function public.is_registre_admin() from public;
revoke all on function public.is_registre_admin() from anon;
grant execute on function public.is_registre_admin() to authenticated;

-- 7) Droits minimaux (principe du moindre privilège)
revoke all on table public.scholarship_registrations from public, anon, authenticated;
revoke all on table public.registre_admins from public, anon, authenticated;
revoke all on table public.submission_attempts from public, anon, authenticated;

-- Administrateurs : lecture seule des colonnes utiles (device_id non exposé)
grant select (id, nom, prenoms, created_at)
  on table public.scholarship_registrations to authenticated;

grant select (user_id)
  on table public.registre_admins to authenticated;

-- 8) Politiques RLS
drop policy if exists "public_can_submit" on public.scholarship_registrations;
drop policy if exists "admins_can_read_registrations" on public.scholarship_registrations;
drop policy if exists "admins_can_read_own_admin_record" on public.registre_admins;

create policy "admins_can_read_registrations"
  on public.scholarship_registrations
  for select
  to authenticated
  using (public.is_registre_admin());

create policy "admins_can_read_own_admin_record"
  on public.registre_admins
  for select
  to authenticated
  using (user_id = (select auth.uid()));

-- =============================================================================
-- 9) AUTORISER L'INSCRIPTION PUBLIQUE SANS EDGE FUNCTION (ACTIF UNIQUEMENT SI
--    USE_EDGE_FUNCTION = false DANS script.js)
--    Si tu utilises l'Edge Function "register-student" + Cloudflare Turnstile
--    (recommandé pour la protection anti-robot côté serveur), NE décommente PAS
--    ce bloc et passe USE_EDGE_FUNCTION = true dans script.js.
-- =============================================================================
-- grant insert (nom, prenoms, device_id)
--   on table public.scholarship_registrations to anon;
--
-- create policy "public_can_submit"
--   on public.scholarship_registrations
--   for insert
--   to anon
--   with check (
--     char_length(btrim(nom)) between 2 and 80
--     and char_length(btrim(prenoms)) between 2 and 120
--     and device_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
--   );

-- =============================================================================
-- 10) SÉCURITÉ SUPABASE AUTH (À VÉRIFIER DANS LE TABLEAU DE BORD)
-- - Dans Authentication > Providers > Email : désactiver "Allow new users to sign up"
--   (actuellement disable_signup = false détecté sur le projet).
-- - Ajouter l'administrateur dans public.registre_admins :
--     insert into public.registre_admins (user_id)
--     values ('COLLE_ICI_LE_USER_UID')
--     on conflict (user_id) do nothing;
-- =============================================================================
