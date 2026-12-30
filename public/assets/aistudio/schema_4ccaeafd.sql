-- À exécuter dans Supabase > SQL Editor.
create extension if not exists pgcrypto;

create table if not exists public.scholarship_registrations (
  id uuid primary key default gen_random_uuid(),
  last_name text not null check (char_length(trim(last_name)) between 2 and 80),
  first_names text not null check (char_length(trim(first_names)) between 2 and 120),
  device_id text not null unique,
  created_at timestamptz not null default now()
);

create table if not exists public.registre_admins (
  user_id uuid primary key references auth.users(id) on delete cascade
);

alter table public.scholarship_registrations enable row level security;
alter table public.registre_admins enable row level security;

-- L'espace public peut uniquement ajouter une inscription.
drop policy if exists "public_can_submit" on public.scholarship_registrations;
create policy "public_can_submit"
on public.scholarship_registrations for insert to anon
with check (true);

-- Seuls les comptes explicitement ajoutés dans registre_admins peuvent lire le registre.
drop policy if exists "admins_can_read_registrations" on public.scholarship_registrations;
create policy "admins_can_read_registrations"
on public.scholarship_registrations for select to authenticated
using (
  exists (
    select 1 from public.registre_admins a
    where a.user_id = (select auth.uid())
  )
);

-- Un administrateur peut vérifier sa propre appartenance à la liste.
drop policy if exists "admins_can_read_own_admin_record" on public.registre_admins;
create policy "admins_can_read_own_admin_record"
on public.registre_admins for select to authenticated
using (user_id = (select auth.uid()));

-- Aucune politique UPDATE ou DELETE : les inscriptions ne peuvent pas être modifiées/supprimées depuis le site.
