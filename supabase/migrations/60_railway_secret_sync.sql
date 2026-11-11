-- Railway customer-service secret sync metadata.
--
-- Values and ciphertext never enter this table. Plaintext is written through to
-- Railway only during the authenticated save request; a missing service is
-- reported as awaiting_service and requires the owner to re-save the secret.
-- Fingerprints are HMAC-SHA-256 values keyed by the project-secret encryption key
-- and scoped to project, secret name, and environment.

begin;

create table if not exists public.project_railway_secret_sync (
  project_id text not null references public.projects (project_id) on delete cascade,
  secret_name text not null,
  environment text not null check (environment in ('development', 'production', 'both')),
  railway_service_id text,
  sync_status text not null check (
    sync_status in ('pending', 'synced', 'awaiting_service', 'failed', 'revoked')
  ),
  value_fingerprint text
    check (value_fingerprint is null or value_fingerprint ~ '^[a-f0-9]{64}$'),
  error_code text check (error_code is null or error_code in (
    'service_missing', 'configuration_unavailable', 'name_rejected',
    'resave_required', 'conflicting_secret', 'metadata_unavailable',
    'provider_rejected', 'provider_unverified', 'provider_failed',
    'provider_removal_unverified'
  )),
  synced_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (project_id, secret_name, environment),
  constraint project_railway_secret_sync_name_format
    check (secret_name ~ '^[A-Za-z_][A-Za-z0-9_]{0,127}$')
);

alter table public.project_railway_secret_sync enable row level security;

drop policy if exists "project_railway_secret_sync_select_own"
  on public.project_railway_secret_sync;
create policy "project_railway_secret_sync_select_own"
  on public.project_railway_secret_sync
  for select
  to authenticated
  using (exists (
    select 1
      from public.projects p
     where p.project_id = project_railway_secret_sync.project_id
       and p.user_id = (select auth.uid())
  ));

revoke all on public.project_railway_secret_sync from public, anon, authenticated;
grant select (
  project_id,
  secret_name,
  environment,
  railway_service_id,
  sync_status,
  value_fingerprint,
  error_code,
  synced_at,
  created_at,
  updated_at
) on public.project_railway_secret_sync to authenticated;

create or replace function public.record_railway_secret_sync(
  p_project_id text,
  p_secret_name text,
  p_environment text,
  p_railway_service_id text,
  p_sync_status text,
  p_value_fingerprint text,
  p_error_code text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user_id uuid := auth.uid();
begin
  if v_user_id is null then
    raise exception using errcode = '42501', message = 'authentication required';
  end if;
  if not exists (
    select 1
      from public.projects p
     where p.project_id = p_project_id
       and p.user_id = v_user_id
  ) then
    raise exception using errcode = '42501', message = 'project owner mismatch';
  end if;
  if p_secret_name is null or p_secret_name !~ '^[A-Za-z_][A-Za-z0-9_]{0,127}$'
     or p_environment is null or p_environment not in ('development', 'production', 'both')
     or p_sync_status is null
     or p_sync_status not in ('pending', 'synced', 'awaiting_service', 'failed', 'revoked')
     or (p_value_fingerprint is not null and p_value_fingerprint !~ '^[a-f0-9]{64}$')
     or (p_sync_status = 'synced' and
       (p_railway_service_id is null or p_value_fingerprint is null))
     or (p_railway_service_id is not null and
       (length(p_railway_service_id) = 0 or length(p_railway_service_id) > 200))
     or (p_error_code is not null and p_error_code not in (
       'service_missing', 'configuration_unavailable', 'name_rejected',
       'resave_required', 'conflicting_secret', 'metadata_unavailable',
       'provider_rejected', 'provider_unverified', 'provider_failed',
       'provider_removal_unverified'
     )) then
    raise exception using errcode = '22023', message = 'invalid Railway secret sync metadata';
  end if;

  insert into public.project_railway_secret_sync (
    project_id, secret_name, environment, railway_service_id, sync_status,
    value_fingerprint, error_code, synced_at, updated_at
  ) values (
    p_project_id, p_secret_name, p_environment, p_railway_service_id, p_sync_status,
    p_value_fingerprint, p_error_code,
    case when p_sync_status = 'synced' then now() else null end,
    now()
  )
  on conflict (project_id, secret_name, environment) do update
    set sync_status = excluded.sync_status,
        railway_service_id = excluded.railway_service_id,
        value_fingerprint = excluded.value_fingerprint,
    error_code = excluded.error_code,
        synced_at = excluded.synced_at,
        updated_at = now();

  return true;
end;
$$;

revoke all on function public.record_railway_secret_sync(text, text, text, text, text, text, text)
  from public, anon;
grant execute on function public.record_railway_secret_sync(text, text, text, text, text, text, text)
  to authenticated;

comment on table public.project_railway_secret_sync is
  'Owner-readable Railway secret-sync metadata only. Never stores secret values, ciphertext, provider responses, or free-form errors.';

commit;
