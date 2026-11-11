begin;

create table if not exists public.project_railway_resources (
  project_id text primary key references public.projects (project_id) on delete cascade,
  provider text not null check (provider in ('railway_postgres', 'neon', 'railway_worker')),
  resource_kind text not null check (resource_kind in ('postgres', 'worker', 'migration')),
  resource_name text not null,
  service_id text,
  environment_id text,
  database_name text,
  role_name text,
  region text,
  encrypted_connection_reference text,
  status text not null check (
    status in (
      'pending',
      'ready',
      'migrating',
      'cutover_pending',
      'cutover_done',
      'failed',
      'provider_unverified',
      'reverting'
    )
  ),
  verification_code text,
  backup_verified_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.project_neon_migration_jobs (
  id uuid primary key default gen_random_uuid(),
  project_id text not null references public.projects (project_id) on delete cascade,
  source_url text not null,
  target_url text not null,
  backup_path text,
  status text not null check (status in ('queued', 'backing_up', 'restoring', 'validating', 'cutover_ready', 'cutover_done', 'failed', 'rolled_back')),
  last_error text,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.project_customer_workers (
  id uuid primary key default gen_random_uuid(),
  project_id text not null references public.projects (project_id) on delete cascade,
  worker_name text not null,
  service_id text,
  environment_id text,
  deployment_id text,
  repository text not null,
  branch text not null default 'main',
  start_command text not null,
  status text not null check (status in ('requested', 'created', 'healthy', 'degraded', 'updating', 'stopped', 'failed', 'deleted')),
  health_check_path text,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, worker_name)
);

alter table public.project_railway_resources enable row level security;
alter table public.project_neon_migration_jobs enable row level security;
alter table public.project_customer_workers enable row level security;

drop policy if exists "project_railway_resources_select_own"
  on public.project_railway_resources;

create policy "project_railway_resources_select_own"
  on public.project_railway_resources
  for select
  to authenticated
  using (exists (
    select 1 from public.projects p where p.project_id = project_railway_resources.project_id and p.user_id = (select auth.uid())
  ));

drop policy if exists "project_neon_migration_jobs_select_own"
  on public.project_neon_migration_jobs;

create policy "project_neon_migration_jobs_select_own"
  on public.project_neon_migration_jobs
  for select
  to authenticated
  using (exists (
    select 1 from public.projects p where p.project_id = project_neon_migration_jobs.project_id and p.user_id = (select auth.uid())
  ));

drop policy if exists "project_customer_workers_select_own"
  on public.project_customer_workers;

create policy "project_customer_workers_select_own"
  on public.project_customer_workers
  for select
  to authenticated
  using (exists (
    select 1 from public.projects p where p.project_id = project_customer_workers.project_id and p.user_id = (select auth.uid())
  ));

revoke all on public.project_railway_resources from public, anon, authenticated;
revoke all on public.project_neon_migration_jobs from public, anon, authenticated;
revoke all on public.project_customer_workers from public, anon, authenticated;

grant select (
  project_id,
  provider,
  resource_kind,
  resource_name,
  service_id,
  environment_id,
  database_name,
  role_name,
  region,
  status,
  verification_code,
  backup_verified_at,
  last_error,
  created_at,
  updated_at
) on public.project_railway_resources to authenticated;

grant select (
  id,
  project_id,
  source_url,
  target_url,
  backup_path,
  status,
  last_error,
  started_at,
  finished_at,
  created_at,
  updated_at
) on public.project_neon_migration_jobs to authenticated;

grant select (
  id,
  project_id,
  worker_name,
  service_id,
  environment_id,
  deployment_id,
  repository,
  branch,
  start_command,
  status,
  health_check_path,
  last_error,
  created_at,
  updated_at
) on public.project_customer_workers to authenticated;

create or replace function public.upsert_project_railway_resource(
  p_project_id text,
  p_provider text,
  p_resource_kind text,
  p_resource_name text,
  p_service_id text,
  p_environment_id text,
  p_database_name text,
  p_role_name text,
  p_region text,
  p_encrypted_connection_reference text,
  p_status text,
  p_verification_code text,
  p_backup_verified_at timestamptz,
  p_last_error text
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
    select 1 from public.projects p where p.project_id = p_project_id and p.user_id = v_user_id
  ) then
    raise exception using errcode = '42501', message = 'project owner mismatch';
  end if;

  insert into public.project_railway_resources (
    project_id, provider, resource_kind, resource_name, service_id, environment_id,
    database_name, role_name, region, encrypted_connection_reference, status,
    verification_code, backup_verified_at, last_error, updated_at
  ) values (
    p_project_id, p_provider, p_resource_kind, p_resource_name, p_service_id,
    p_environment_id, p_database_name, p_role_name, p_region,
    p_encrypted_connection_reference, p_status, p_verification_code,
    p_backup_verified_at, p_last_error, now()
  )
  on conflict (project_id) do update
    set provider = excluded.provider,
        resource_kind = excluded.resource_kind,
        resource_name = excluded.resource_name,
        service_id = excluded.service_id,
        environment_id = excluded.environment_id,
        database_name = excluded.database_name,
        role_name = excluded.role_name,
        region = excluded.region,
        encrypted_connection_reference = excluded.encrypted_connection_reference,
        status = excluded.status,
        verification_code = excluded.verification_code,
        backup_verified_at = excluded.backup_verified_at,
        last_error = excluded.last_error,
        updated_at = now();

  return true;
end;
$$;

revoke all on function public.upsert_project_railway_resource(text, text, text, text, text, text, text, text, text, text, text, text, timestamptz, text)
  from public, anon;
grant execute on function public.upsert_project_railway_resource(text, text, text, text, text, text, text, text, text, text, text, text, timestamptz, text)
  to authenticated;

comment on table public.project_railway_resources is 'Metadata-only tracking for Railway-provisioned customer databases and worker resources. Credentials are never stored here.';
comment on table public.project_neon_migration_jobs is 'Durable Neon-to-Railway migration state for customer projects. No source or target connection secret is persisted.';
comment on table public.project_customer_workers is 'Customer worker deployment metadata for Railway worker services. Secrets remain in provider variables and encrypted project secrets.';

commit;
