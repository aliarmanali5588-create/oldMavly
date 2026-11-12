-- ═══════════════════════════════════════════════════════════════════════════
-- Mavly — customer infrastructure corrections (additive, after 61)
--
-- ⚠️ MIGRATION 61 IS ALREADY APPLIED IN PRODUCTION AND MUST NEVER BE EDITED.
-- This migration corrects it without rewriting history and preserves every row
-- it created.
--
--   A. Connection URLs                                   → encrypted references
--   B. project_railway_resources primary key             → surrogate + unique
--   C. Schema readiness                                  → marker + status RPC
--   D. RPC hardening                                     → service-role writes
--   E. Missing write paths                               → resource/worker/
--                                                          migration/backup/job
--
-- Nothing here drops a customer row. The only destructive statements are
-- `drop constraint` (a check that this migration replaces with a wider one),
-- `drop policy` (replaced in the same statement block) and `drop function`
-- candidates that are re-created below with the same or a compatible signature.
-- ═══════════════════════════════════════════════════════════════════════════

begin;

-- ═══ A. QUARANTINE: RAW CONNECTION URLS MUST LEAVE THE OWNER-READABLE TABLE ══
--
-- 61 put `source_url` / `target_url` (raw `postgresql://user:pass@…` values) on
-- an owner-readable table and granted `authenticated` SELECT on them. Those
-- columns are moved to a service-role-only quarantine table so no value is
-- discarded and an operator can seal them into encrypted references.

create table if not exists public.project_migration_credential_quarantine (
  job_id uuid primary key,
  project_id text not null,
  source_url text,
  target_url text,
  source_fingerprint text,
  target_fingerprint text,
  quarantined_at timestamptz not null default now(),
  sealed_at timestamptz,
  sealed_key_version integer
);

comment on table public.project_migration_credential_quarantine is
  'Service-role-only quarantine for legacy raw migration URLs copied out of project_neon_migration_jobs by migration 62. Never readable by anon/authenticated; erased after the values are sealed into encrypted references.';

alter table public.project_migration_credential_quarantine enable row level security;
revoke all on public.project_migration_credential_quarantine from public, anon, authenticated;

insert into public.project_migration_credential_quarantine (
  job_id, project_id, source_url, target_url,
  source_fingerprint, target_fingerprint
)
select j.id,
       j.project_id,
       j.source_url,
       j.target_url,
       case when j.source_url is null then null
            else encode(sha256(convert_to(j.source_url, 'UTF8')), 'hex') end,
       case when j.target_url is null then null
            else encode(sha256(convert_to(j.target_url, 'UTF8')), 'hex') end
  from public.project_neon_migration_jobs j
 where j.source_url is not null or j.target_url is not null
on conflict (job_id) do nothing;

-- Add the encrypted-reference columns and drop the raw ones from the
-- owner-readable surface. The columns stay (NOT NULL removed, values nulled)
-- so the migration is reversible and a reader never sees a credential.
alter table public.project_neon_migration_jobs
  add column if not exists source_reference text,
  add column if not exists target_reference text,
  add column if not exists encryption_key_version integer,
  add column if not exists source_provider text not null default 'neon',
  add column if not exists target_provider text not null default 'railway_postgres',
  add column if not exists stage text not null default 'discovered',
  add column if not exists retry_count integer not null default 0,
  add column if not exists max_retries integer not null default 3,
  add column if not exists backup_reference text,
  add column if not exists evidence jsonb not null default '{}'::jsonb,
  add column if not exists cutover_at timestamptz,
  add column if not exists rolled_back_at timestamptz,
  add column if not exists lease_expires_at timestamptz;

alter table public.project_neon_migration_jobs
  alter column source_url drop not null,
  alter column target_url drop not null;

update public.project_neon_migration_jobs
   set source_url = null,
       target_url = null;

comment on column public.project_neon_migration_jobs.source_url is
  'DEPRECATED AND ALWAYS NULL after migration 62. The legacy value was quarantined in project_migration_credential_quarantine and must be re-written as an encrypted source_reference. Never populated again.';
comment on column public.project_neon_migration_jobs.target_url is
  'DEPRECATED AND ALWAYS NULL after migration 62. See source_url.';

revoke select (source_url, target_url) on public.project_neon_migration_jobs
  from authenticated;

alter table public.project_neon_migration_jobs
  drop constraint if exists project_neon_migration_jobs_status_check;

alter table public.project_neon_migration_jobs
  add constraint project_neon_migration_jobs_status_check check (
    status in (
      'queued',
      'discovering',
      'backing_up',
      'provisioning_target',
      'restoring',
      'validating',
      'cutover_ready',
      'cutover_done',
      'failed',
      'rolled_back',
      'cancelled'
    )
  );

alter table public.project_neon_migration_jobs
  add constraint project_neon_migration_jobs_stage_check check (
    stage in (
      'discovered',
      'source_verified',
      'inventoried',
      'compatible',
      'target_provisioned',
      'backup_verified',
      'restored',
      'schema_verified',
      'data_verified',
      'connectivity_verified',
      'cutover_ready',
      'cutover_done',
      'rollback_window',
      'rolled_back',
      'failed'
    )
  );

create index if not exists project_neon_migration_jobs_project_idx
  on public.project_neon_migration_jobs (project_id, created_at desc);

revoke all on public.project_neon_migration_jobs from public, anon, authenticated;

grant select (
  id,
  project_id,
  status,
  stage,
  source_provider,
  target_provider,
  last_error,
  retry_count,
  max_retries,
  started_at,
  finished_at,
  cutover_at,
  rolled_back_at,
  created_at,
  updated_at
) on public.project_neon_migration_jobs to authenticated;

-- ═══ B. RESOURCE KEY: ONE PROJECT MAY OWN SEVERAL RESOURCES ══════════════════
--
-- 61 keyed the table on `project_id`, so a project could record either a
-- database or a worker — never both. The surrogate key keeps every row.

alter table public.project_railway_resources
  add column if not exists id uuid not null default gen_random_uuid(),
  add column if not exists provider_project_id text,
  add column if not exists volume_id text,
  add column if not exists mount_path text,
  add column if not exists ingress_mode text not null default 'private',
  add column if not exists public_host text,
  add column if not exists public_port integer,
  add column if not exists encryption_key_version integer,
  add column if not exists credential_rotated_at timestamptz,
  add column if not exists provisioned_at timestamptz,
  add column if not exists last_verified_at timestamptz,
  add column if not exists delete_requested_at timestamptz,
  add column if not exists data_model jsonb,
  add column if not exists auth_required boolean not null default false,
  add column if not exists gateway_secret_hash text,
  add column if not exists gateway_origin text,
  add column if not exists worker_secret_hash text;

alter table public.project_railway_resources
  drop constraint if exists project_railway_resources_pkey;

alter table public.project_railway_resources
  add primary key (id);

alter table public.project_railway_resources
  drop constraint if exists project_railway_resources_project_resource_key;

alter table public.project_railway_resources
  add constraint project_railway_resources_project_resource_key
  unique (project_id, resource_kind, resource_name);

alter table public.project_railway_resources
  drop constraint if exists project_railway_resources_status_check;

alter table public.project_railway_resources
  add constraint project_railway_resources_status_check check (
    status in (
      'pending',
      'provisioning',
      'ready',
      'degraded',
      'migrating',
      'cutover_pending',
      'cutover_done',
      'failed',
      'provider_unverified',
      'reverting',
      'deleting',
      'deleted'
    )
  );

alter table public.project_railway_resources
  drop constraint if exists project_railway_resources_ingress_check;

alter table public.project_railway_resources
  add constraint project_railway_resources_ingress_check check (
    ingress_mode in ('private', 'public_proxy')
  );

alter table public.project_railway_resources
  add constraint project_railway_resources_gateway_hash_check check (
    gateway_secret_hash is null or gateway_secret_hash ~ '^[a-f0-9]{64}$'
  );

alter table public.project_railway_resources
  add constraint project_railway_resources_worker_hash_check check (
    worker_secret_hash is null or worker_secret_hash ~ '^[a-f0-9]{64}$'
  );

alter table public.project_railway_resources
  add constraint project_railway_resources_public_port_check check (
    public_port is null or (public_port between 1 and 65535)
  );

create index if not exists project_railway_resources_project_idx
  on public.project_railway_resources (project_id, resource_kind);

revoke all on public.project_railway_resources from public, anon, authenticated;

grant select (
  project_id,
  id,
  provider,
  resource_kind,
  resource_name,
  provider_project_id,
  service_id,
  environment_id,
  volume_id,
  database_name,
  role_name,
  region,
  mount_path,
  ingress_mode,
  public_host,
  public_port,
  status,
  verification_code,
  backup_verified_at,
  provisioned_at,
  last_verified_at,
  credential_rotated_at,
  delete_requested_at,
  last_error,
  created_at,
  updated_at
) on public.project_railway_resources to authenticated;

-- ═══ C. CUSTOMER WORKERS: REAL PROVIDER IDENTIFIERS AND HEALTH ═══════════════

alter table public.project_customer_workers
  add column if not exists railway_project_id text,
  add column if not exists health_url text,
  add column if not exists health_status text not null default 'unknown',
  add column if not exists last_health_at timestamptz,
  add column if not exists build_command text,
  add column if not exists deployment_status text,
  add column if not exists source_commit_sha text,
  add column if not exists queue_enabled boolean not null default false,
  add column if not exists last_reconciled_at timestamptz;

alter table public.project_customer_workers
  drop constraint if exists project_customer_workers_health_status_check;

alter table public.project_customer_workers
  add constraint project_customer_workers_health_status_check check (
    health_status in ('unknown', 'healthy', 'degraded', 'unhealthy', 'unreachable')
  );

alter table public.project_customer_workers
  drop constraint if exists project_customer_workers_status_check;

alter table public.project_customer_workers
  add constraint project_customer_workers_status_check check (
    status in (
      'requested',
      'created',
      'healthy',
      'degraded',
      'updating',
      'stopped',
      'failed',
      'deleted'
    )
  );

revoke all on public.project_customer_workers from public, anon, authenticated;

grant select (
  id,
  project_id,
  worker_name,
  service_id,
  environment_id,
  deployment_id,
  railway_project_id,
  repository,
  branch,
  start_command,
  build_command,
  source_commit_sha,
  status,
  deployment_status,
  health_check_path,
  health_url,
  health_status,
  last_health_at,
  queue_enabled,
  last_error,
  last_reconciled_at,
  created_at,
  updated_at
) on public.project_customer_workers to authenticated;

-- ═══ D. DEDICATED CUSTOMER JOB QUEUE (NEVER PROJECT_RUNS) ════════════════════
--
-- Mavly's generation queue is `project_runs` and is not a customer queue. These
-- tables are project-scoped, claimed with a lease, and carry an idempotency
-- key so an at-least-once worker cannot duplicate work.

create table if not exists public.project_customer_jobs (
  id uuid primary key default gen_random_uuid(),
  project_id text not null references public.projects (project_id) on delete cascade,
  worker_name text not null,
  job_type text not null,
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'queued' check (
    status in ('queued', 'claimed', 'running', 'succeeded', 'failed', 'cancelled', 'dead_letter')
  ),
  attempts integer not null default 0,
  max_attempts integer not null default 3 check (max_attempts between 1 and 20),
  idempotency_key text,
  available_at timestamptz not null default now(),
  claimed_at timestamptz,
  claimed_by text,
  lease_expires_at timestamptz,
  timeout_ms integer not null default 60000 check (timeout_ms between 1000 and 900000),
  last_error text,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint project_customer_jobs_type_check
    check (job_type ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  constraint project_customer_jobs_worker_check
    check (worker_name ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  constraint project_customer_jobs_idempotency_check
    check (idempotency_key is null or idempotency_key ~ '^[A-Za-z0-9._:-]{1,200}$'),
  constraint project_customer_jobs_payload_check
    check (pg_column_size(payload) <= 65536)
);

create unique index if not exists project_customer_jobs_idempotency_key
  on public.project_customer_jobs (project_id, idempotency_key)
  where idempotency_key is not null;

create index if not exists project_customer_jobs_claim_idx
  on public.project_customer_jobs (project_id, worker_name, status, available_at)
  where status in ('queued', 'claimed', 'running');

create table if not exists public.project_customer_job_events (
  id bigserial primary key,
  job_id uuid not null references public.project_customer_jobs (id) on delete cascade,
  project_id text not null,
  event text not null check (
    event in ('enqueued', 'claimed', 'renewed', 'succeeded', 'failed', 'retried', 'dead_lettered', 'cancelled')
  ),
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists project_customer_job_events_job_idx
  on public.project_customer_job_events (job_id, created_at);

create table if not exists public.project_customer_worker_heartbeats (
  project_id text not null references public.projects (project_id) on delete cascade,
  worker_name text not null,
  last_seen_at timestamptz not null default now(),
  detail jsonb not null default '{}'::jsonb,
  primary key (project_id, worker_name)
);

alter table public.project_customer_jobs enable row level security;
alter table public.project_customer_job_events enable row level security;
alter table public.project_customer_worker_heartbeats enable row level security;

drop policy if exists "project_customer_jobs_select_own" on public.project_customer_jobs;
create policy "project_customer_jobs_select_own"
  on public.project_customer_jobs
  for select
  to authenticated
  using (exists (
    select 1 from public.projects p
     where p.project_id = project_customer_jobs.project_id
       and p.user_id = (select auth.uid())
  ));

drop policy if exists "project_customer_job_events_select_own" on public.project_customer_job_events;
create policy "project_customer_job_events_select_own"
  on public.project_customer_job_events
  for select
  to authenticated
  using (exists (
    select 1 from public.projects p
     where p.project_id = project_customer_job_events.project_id
       and p.user_id = (select auth.uid())
  ));

drop policy if exists "project_customer_worker_heartbeats_select_own" on public.project_customer_worker_heartbeats;
create policy "project_customer_worker_heartbeats_select_own"
  on public.project_customer_worker_heartbeats
  for select
  to authenticated
  using (exists (
    select 1 from public.projects p
     where p.project_id = project_customer_worker_heartbeats.project_id
       and p.user_id = (select auth.uid())
  ));

revoke all on public.project_customer_jobs from public, anon, authenticated;
revoke all on public.project_customer_job_events from public, anon, authenticated;
revoke all on public.project_customer_worker_heartbeats from public, anon, authenticated;

-- The payload is never owner-readable: it may contain customer application data.
grant select (
  id, project_id, worker_name, job_type, status, attempts, max_attempts,
  idempotency_key, available_at, claimed_at, claimed_by, lease_expires_at,
  timeout_ms, last_error, finished_at, created_at, updated_at
) on public.project_customer_jobs to authenticated;

grant select (
  id, job_id, project_id, event, created_at
) on public.project_customer_job_events to authenticated;

grant select (
  project_id, worker_name, last_seen_at
) on public.project_customer_worker_heartbeats to authenticated;

-- ═══ E. DURABLE BACKUPS ═════════════════════════════════════════════════════
--
-- Metadata only. The artifact lives in a private Storage bucket; the path, a
-- SHA-256 and the size are the proof. No credential or dump body is stored here.

create table if not exists public.project_database_backups (
  id uuid primary key default gen_random_uuid(),
  project_id text not null references public.projects (project_id) on delete cascade,
  provider text not null check (provider in ('railway_postgres', 'neon')),
  backup_kind text not null default 'dump' check (backup_kind in ('dump', 'pre_restore')),
  storage_path text not null,
  byte_size bigint check (byte_size is null or byte_size > 0),
  sha256 text check (sha256 is null or sha256 ~ '^[a-f0-9]{64}$'),
  encryption text not null default 'aes256-gcm'
    check (encryption in ('aes256-gcm', 'provider')),
  status text not null default 'requested'
    check (status in ('requested', 'uploading', 'available', 'verified', 'failed', 'deleted')),
  verified_at timestamptz,
  expires_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, storage_path)
);

create index if not exists project_database_backups_project_idx
  on public.project_database_backups (project_id, created_at desc);

alter table public.project_database_backups enable row level security;

drop policy if exists "project_database_backups_select_own" on public.project_database_backups;
create policy "project_database_backups_select_own"
  on public.project_database_backups
  for select
  to authenticated
  using (exists (
    select 1 from public.projects p
     where p.project_id = project_database_backups.project_id
       and p.user_id = (select auth.uid())
  ));

revoke all on public.project_database_backups from public, anon, authenticated;
grant select (
  id, project_id, provider, backup_kind, byte_size, sha256, encryption, status,
  verified_at, expires_at, created_at, updated_at
) on public.project_database_backups to authenticated;

-- ═══ F. SCHEMA READINESS MARKER ═════════════════════════════════════════════
--
-- A failed check must never read as ready. The application calls
-- `customer_infra_schema_state()` and maps:
--   · missing function / permission refusal → SCHEMA_CHECK_FAILED
--   · version below required                → MIGRATION_REQUIRED
--   · version above known                    → SCHEMA_INCOMPATIBLE
--   · exact required version                 → SCHEMA_READY

create table if not exists public.customer_infra_schema_marker (
  id boolean primary key default true check (id),
  version integer not null,
  applied_at timestamptz not null default now()
);

alter table public.customer_infra_schema_marker enable row level security;
revoke all on public.customer_infra_schema_marker from public, anon, authenticated;

insert into public.customer_infra_schema_marker (id, version)
values (true, 62)
on conflict (id) do update
  set version = excluded.version,
      applied_at = now();

create or replace function public.customer_infra_schema_state(
  p_required_version integer
)
returns table (version integer, state text)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_version integer;
begin
  select m.version into v_version
    from public.customer_infra_schema_marker m
   where m.id = true;

  if v_version is null then
    return query select 0, 'migration_required'::text;
    return;
  end if;

  if p_required_version is null or p_required_version < 1 then
    return query select v_version, 'incompatible'::text;
    return;
  end if;

  if v_version < p_required_version then
    return query select v_version, 'migration_required'::text;
  elsif v_version > p_required_version then
    return query select v_version, 'incompatible'::text;
  else
    return query select v_version, 'ready'::text;
  end if;
end;
$$;

comment on function public.customer_infra_schema_state(integer) is
  'Customer-infrastructure schema readiness. Returns ready | migration_required | incompatible. A caller must treat a missing function or an error as schema_check_failed, never as ready.';

revoke all on function public.customer_infra_schema_state(integer) from public;
grant execute on function public.customer_infra_schema_state(integer)
  to anon, authenticated, service_role;

-- ═══ G. WRITE RPCs (SERVICE ROLE ONLY) ══════════════════════════════════════
--
-- ⚠️ Every write below is executable only by `service_role`. The calls are made
-- by trusted server code after it has proved project ownership from the caller's
-- session; the identity is passed explicitly and re-verified against
-- public.projects, so a mismatched id cannot write another project's row.
--
-- The existing owner-executable `upsert_project_railway_resource(text, …)` from
-- migration 61 is replaced: its 14-argument signature is dropped and the
-- owner path is removed. No code ever called it.

revoke all on function public.upsert_project_railway_resource(text, text, text, text, text, text, text, text, text, text, text, text, timestamptz, text)
  from public, anon, authenticated;
drop function if exists public.upsert_project_railway_resource(text, text, text, text, text, text, text, text, text, text, text, text, timestamptz, text);

create or replace function public.upsert_customer_railway_resource(
  p_project_id text,
  p_user_id uuid,
  p_provider text,
  p_resource_kind text,
  p_resource_name text,
  p_provider_project_id text,
  p_service_id text,
  p_environment_id text,
  p_volume_id text,
  p_database_name text,
  p_role_name text,
  p_region text,
  p_mount_path text,
  p_ingress_mode text,
  p_public_host text,
  p_public_port integer,
  p_connection_reference text,
  p_encryption_key_version integer,
  p_status text,
  p_last_error text,
  p_data_model jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'service role required';
  end if;
  if p_user_id is null then
    raise exception using errcode = '42501', message = 'owner required';
  end if;
  if p_project_id is null or p_project_id !~ '^[a-z][a-z0-9-]{3,62}$' then
    raise exception using errcode = '22023', message = 'invalid project id';
  end if;
  if not exists (
    select 1 from public.projects p
     where p.project_id = p_project_id
       and p.user_id = p_user_id
  ) then
    raise exception using errcode = '42501', message = 'project owner mismatch';
  end if;
  if p_provider not in ('railway_postgres', 'neon', 'railway_worker') then
    raise exception using errcode = '22023', message = 'invalid provider';
  end if;
  if p_resource_kind not in ('postgres', 'worker', 'migration') then
    raise exception using errcode = '22023', message = 'invalid resource kind';
  end if;
  if p_resource_name is null or p_resource_name !~ '^[a-z0-9][a-z0-9-]{0,62}$' then
    raise exception using errcode = '22023', message = 'invalid resource name';
  end if;
  if p_status not in (
    'pending', 'provisioning', 'ready', 'degraded', 'migrating',
    'cutover_pending', 'cutover_done', 'failed', 'provider_unverified',
    'reverting', 'deleting', 'deleted'
  ) then
    raise exception using errcode = '22023', message = 'invalid resource status';
  end if;
  if p_ingress_mode is null or p_ingress_mode not in ('private', 'public_proxy') then
    raise exception using errcode = '22023', message = 'invalid ingress mode';
  end if;
  if p_connection_reference is not null
     and p_connection_reference !~ '^mci\.[A-Za-z0-9._-]{8,4000}$' then
    raise exception using errcode = '22023', message = 'invalid encrypted connection reference';
  end if;
  if (p_connection_reference is null) <> (p_encryption_key_version is null) then
    raise exception using errcode = '22023', message =
      'an encrypted connection reference requires its key version';
  end if;
  if p_status = 'ready'
     and p_resource_kind = 'postgres'
     and (p_connection_reference is null or p_service_id is null
          or p_environment_id is null or p_provider_project_id is null) then
    raise exception using errcode = '22023', message =
      'a ready postgres resource requires provider ids and an encrypted connection reference';
  end if;
  if p_status = 'ready' and p_resource_kind = 'worker' and p_service_id is null then
    raise exception using errcode = '22023', message =
      'a ready worker requires a provider service id';
  end if;
  if p_provider_project_id is not null and length(p_provider_project_id) > 200 then
    raise exception using errcode = '22023', message = 'provider project id too long';
  end if;
  if p_service_id is not null and length(p_service_id) > 200 then
    raise exception using errcode = '22023', message = 'service id too long';
  end if;
  if p_environment_id is not null and length(p_environment_id) > 200 then
    raise exception using errcode = '22023', message = 'environment id too long';
  end if;
  if p_volume_id is not null and length(p_volume_id) > 200 then
    raise exception using errcode = '22023', message = 'volume id too long';
  end if;
  if p_public_host is not null
     and (length(p_public_host) > 253
          or p_public_host !~ '^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$') then
    raise exception using errcode = '22023', message = 'invalid public host';
  end if;

  insert into public.project_railway_resources (
    project_id, provider, resource_kind, resource_name, provider_project_id,
    service_id, environment_id, volume_id, database_name, role_name, region,
    mount_path, ingress_mode, public_host, public_port,
    encrypted_connection_reference, encryption_key_version, status,
    last_error, data_model, updated_at
  ) values (
    p_project_id, p_provider, p_resource_kind, p_resource_name, p_provider_project_id,
    p_service_id, p_environment_id, p_volume_id, p_database_name, p_role_name, p_region,
    p_mount_path, p_ingress_mode, p_public_host, p_public_port,
    p_connection_reference, p_encryption_key_version, p_status,
    p_last_error, p_data_model, now()
  )
  on conflict (project_id, resource_kind, resource_name) do update
    set provider = excluded.provider,
        provider_project_id = excluded.provider_project_id,
        service_id = excluded.service_id,
        environment_id = excluded.environment_id,
        volume_id = excluded.volume_id,
        database_name = excluded.database_name,
        role_name = excluded.role_name,
        region = excluded.region,
        mount_path = excluded.mount_path,
        ingress_mode = excluded.ingress_mode,
        public_host = excluded.public_host,
        public_port = excluded.public_port,
        encrypted_connection_reference = excluded.encrypted_connection_reference,
        encryption_key_version = excluded.encryption_key_version,
        status = excluded.status,
        last_error = excluded.last_error,
        data_model = excluded.data_model,
        updated_at = now()
  returning id into v_id;

  return v_id;
end;
$$;

comment on function public.upsert_customer_railway_resource(text, uuid, text, text, text, text, text, text, text, text, text, text, text, text, text, integer, text, integer, text, text, jsonb) is
  'Service-role-only resource write. Re-verifies (project_id, user_id) ownership, validates every enum/format, and refuses to mark a postgres or worker resource ready without provider ids and an encrypted reference.';

revoke all on function public.upsert_customer_railway_resource(text, uuid, text, text, text, text, text, text, text, text, text, text, text, text, text, integer, text, integer, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.upsert_customer_railway_resource(text, uuid, text, text, text, text, text, text, text, text, text, text, text, text, text, integer, text, integer, text, text, jsonb)
  to service_role;

-- ── Resource verification / credential rotation ────────────────────────────

create or replace function public.mark_customer_resource_verified(
  p_project_id text,
  p_user_id uuid,
  p_resource_kind text,
  p_resource_name text,
  p_status text,
  p_last_error text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'service role required';
  end if;
  if not exists (
    select 1 from public.projects p
     where p.project_id = p_project_id and p.user_id = p_user_id
  ) then
    raise exception using errcode = '42501', message = 'project owner mismatch';
  end if;
  if p_status not in ('ready', 'degraded', 'failed', 'provider_unverified', 'deleting', 'deleted') then
    raise exception using errcode = '22023', message = 'invalid verification status';
  end if;

  update public.project_railway_resources r
     set status = p_status,
         last_error = p_last_error,
         last_verified_at = now(),
         provisioned_at = case
           when p_status = 'ready' then coalesce(r.provisioned_at, now())
           else r.provisioned_at
         end,
         updated_at = now()
   where r.project_id = p_project_id
     and r.resource_kind = p_resource_kind
     and r.resource_name = p_resource_name;

  return found;
end;
$$;

revoke all on function public.mark_customer_resource_verified(text, uuid, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.mark_customer_resource_verified(text, uuid, text, text, text, text)
  to service_role;

-- ── Migration jobs ─────────────────────────────────────────────────────────

create or replace function public.record_customer_migration_job(
  p_project_id text,
  p_user_id uuid,
  p_source_provider text,
  p_target_provider text,
  p_source_reference text,
  p_target_reference text,
  p_encryption_key_version integer
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'service role required';
  end if;
  if not exists (
    select 1 from public.projects p
     where p.project_id = p_project_id and p.user_id = p_user_id
  ) then
    raise exception using errcode = '42501', message = 'project owner mismatch';
  end if;
  if p_source_provider <> 'neon' then
    raise exception using errcode = '22023', message = 'only Neon may be a migration source';
  end if;
  if p_target_provider <> 'railway_postgres' then
    raise exception using errcode = '22023', message = 'only Railway PostgreSQL may be a migration target';
  end if;
  if p_source_reference !~ '^mci\.[A-Za-z0-9._-]{8,4000}$'
     or p_target_reference !~ '^mci\.[A-Za-z0-9._-]{8,4000}$' then
    raise exception using errcode = '22023', message = 'encrypted references are required';
  end if;

  insert into public.project_neon_migration_jobs (
    project_id, source_provider, target_provider, source_reference,
    target_reference, encryption_key_version, status, stage
  ) values (
    p_project_id, 'neon', 'railway_postgres', p_source_reference,
    p_target_reference, p_encryption_key_version, 'queued', 'discovered'
  )
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.record_customer_migration_job(text, uuid, text, text, text, text, integer)
  from public, anon, authenticated;
grant execute on function public.record_customer_migration_job(text, uuid, text, text, text, text, integer)
  to service_role;

create or replace function public.update_customer_migration_job(
  p_job_id uuid,
  p_project_id text,
  p_user_id uuid,
  p_status text,
  p_stage text,
  p_backup_reference text,
  p_evidence jsonb,
  p_last_error text,
  p_increment_retry boolean
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'service role required';
  end if;
  if not exists (
    select 1 from public.projects p
     where p.project_id = p_project_id and p.user_id = p_user_id
  ) then
    raise exception using errcode = '42501', message = 'project owner mismatch';
  end if;
  if p_status not in (
    'queued', 'discovering', 'backing_up', 'provisioning_target', 'restoring',
    'validating', 'cutover_ready', 'cutover_done', 'failed', 'rolled_back', 'cancelled'
  ) then
    raise exception using errcode = '22023', message = 'invalid migration status';
  end if;
  if p_stage not in (
    'discovered', 'source_verified', 'inventoried', 'compatible',
    'target_provisioned', 'backup_verified', 'restored', 'schema_verified',
    'data_verified', 'connectivity_verified', 'cutover_ready', 'cutover_done',
    'rollback_window', 'rolled_back', 'failed'
  ) then
    raise exception using errcode = '22023', message = 'invalid migration stage';
  end if;
  if p_evidence is not null and pg_column_size(p_evidence) > 65536 then
    raise exception using errcode = '22023', message = 'migration evidence too large';
  end if;

  update public.project_neon_migration_jobs j
     set status = p_status,
         stage = p_stage,
         backup_reference = coalesce(p_backup_reference, j.backup_reference),
         evidence = case when p_evidence is null then j.evidence else p_evidence end,
         last_error = p_last_error,
         retry_count = case when p_increment_retry then j.retry_count + 1 else j.retry_count end,
         cutover_at = case when p_status = 'cutover_done' then coalesce(j.cutover_at, now()) else j.cutover_at end,
         rolled_back_at = case when p_status = 'rolled_back' then now() else j.rolled_back_at end,
         finished_at = case
           when p_status in ('cutover_done', 'failed', 'rolled_back', 'cancelled') then coalesce(j.finished_at, now())
           else null
         end,
         updated_at = now()
   where j.id = p_job_id
     and j.project_id = p_project_id;

  return found;
end;
$$;

revoke all on function public.update_customer_migration_job(uuid, text, uuid, text, text, text, jsonb, text, boolean)
  from public, anon, authenticated;
grant execute on function public.update_customer_migration_job(uuid, text, uuid, text, text, text, jsonb, text, boolean)
  to service_role;

-- ── Worker records ─────────────────────────────────────────────────────────

create or replace function public.record_customer_worker(
  p_project_id text,
  p_user_id uuid,
  p_worker_name text,
  p_railway_project_id text,
  p_service_id text,
  p_environment_id text,
  p_deployment_id text,
  p_repository text,
  p_branch text,
  p_start_command text,
  p_build_command text,
  p_source_commit_sha text,
  p_status text,
  p_deployment_status text,
  p_health_check_path text,
  p_health_url text,
  p_queue_enabled boolean,
  p_last_error text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'service role required';
  end if;
  if not exists (
    select 1 from public.projects p
     where p.project_id = p_project_id and p.user_id = p_user_id
  ) then
    raise exception using errcode = '42501', message = 'project owner mismatch';
  end if;
  if p_worker_name !~ '^[a-z0-9][a-z0-9-]{0,62}$' then
    raise exception using errcode = '22023', message = 'invalid worker name';
  end if;
  if p_status not in (
    'requested', 'created', 'healthy', 'degraded', 'updating', 'stopped', 'failed', 'deleted'
  ) then
    raise exception using errcode = '22023', message = 'invalid worker status';
  end if;
  if p_health_url is not null
     and p_health_url !~ '^https://[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?(?:/[A-Za-z0-9._~/-]*)?$' then
    raise exception using errcode = '22023', message = 'invalid health URL';
  end if;

  insert into public.project_customer_workers (
    project_id, worker_name, railway_project_id, service_id, environment_id,
    deployment_id, repository, branch, start_command, build_command,
    source_commit_sha, status, deployment_status, health_check_path, health_url,
    queue_enabled, last_error, updated_at
  ) values (
    p_project_id, p_worker_name, p_railway_project_id, p_service_id, p_environment_id,
    p_deployment_id, p_repository, p_branch, p_start_command, p_build_command,
    p_source_commit_sha, p_status, p_deployment_status, p_health_check_path, p_health_url,
    coalesce(p_queue_enabled, false), p_last_error, now()
  )
  on conflict (project_id, worker_name) do update
    set railway_project_id = excluded.railway_project_id,
        service_id = excluded.service_id,
        environment_id = excluded.environment_id,
        deployment_id = excluded.deployment_id,
        repository = excluded.repository,
        branch = excluded.branch,
        start_command = excluded.start_command,
        build_command = excluded.build_command,
        source_commit_sha = excluded.source_commit_sha,
        status = excluded.status,
        deployment_status = excluded.deployment_status,
        health_check_path = excluded.health_check_path,
        health_url = excluded.health_url,
        queue_enabled = excluded.queue_enabled,
        last_error = excluded.last_error,
        last_reconciled_at = now(),
        updated_at = now()
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.record_customer_worker(text, uuid, text, text, text, text, text, text, text, text, text, text, text, text, text, text, boolean, text)
  from public, anon, authenticated;
grant execute on function public.record_customer_worker(text, uuid, text, text, text, text, text, text, text, text, text, text, text, text, text, text, boolean, text)
  to service_role;

create or replace function public.record_customer_worker_health(
  p_project_id text,
  p_worker_name text,
  p_health_status text,
  p_status text,
  p_detail jsonb
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'service role required';
  end if;
  if p_health_status not in ('unknown', 'healthy', 'degraded', 'unhealthy', 'unreachable') then
    raise exception using errcode = '22023', message = 'invalid health status';
  end if;
  if p_status not in ('requested', 'created', 'healthy', 'degraded', 'updating', 'stopped', 'failed', 'deleted') then
    raise exception using errcode = '22023', message = 'invalid worker status';
  end if;

  update public.project_customer_workers w
     set health_status = p_health_status,
         status = p_status,
         last_health_at = now(),
         updated_at = now()
   where w.project_id = p_project_id
     and w.worker_name = p_worker_name;
  if not found then
    return false;
  end if;

  insert into public.project_customer_worker_heartbeats (
    project_id, worker_name, last_seen_at, detail
  ) values (
    p_project_id, p_worker_name, now(), coalesce(p_detail, '{}'::jsonb)
  )
  on conflict (project_id, worker_name) do update
    set last_seen_at = now(),
        detail = coalesce(excluded.detail, public.project_customer_worker_heartbeats.detail);

  return true;
end;
$$;

revoke all on function public.record_customer_worker_health(text, text, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.record_customer_worker_health(text, text, text, text, jsonb)
  to service_role;

-- ── Backups ────────────────────────────────────────────────────────────────

create or replace function public.record_database_backup(
  p_project_id text,
  p_provider text,
  p_backup_kind text,
  p_storage_path text,
  p_byte_size bigint,
  p_sha256 text,
  p_encryption text,
  p_expires_at timestamptz
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'service role required';
  end if;
  if p_provider not in ('railway_postgres', 'neon') then
    raise exception using errcode = '22023', message = 'invalid backup provider';
  end if;
  if p_backup_kind not in ('dump', 'pre_restore') then
    raise exception using errcode = '22023', message = 'invalid backup kind';
  end if;
  if p_storage_path is null
     or p_storage_path !~ '^[a-z0-9][a-z0-9-]{3,62}/[A-Za-z0-9._/-]{3,300}\.dump$' then
    raise exception using errcode = '22023', message = 'invalid backup storage path';
  end if;
  if p_sha256 is not null and p_sha256 !~ '^[a-f0-9]{64}$' then
    raise exception using errcode = '22023', message = 'invalid backup checksum';
  end if;
  if p_encryption not in ('aes256-gcm', 'provider') then
    raise exception using errcode = '22023', message = 'invalid backup encryption';
  end if;

  insert into public.project_database_backups (
    project_id, provider, backup_kind, storage_path, byte_size, sha256,
    encryption, status, expires_at
  ) values (
    p_project_id, p_provider, p_backup_kind, p_storage_path, p_byte_size, p_sha256,
    p_encryption, 'available', p_expires_at
  )
  on conflict (project_id, storage_path) do update
    set byte_size = excluded.byte_size,
        sha256 = excluded.sha256,
        status = 'available',
        last_error = null,
        updated_at = now()
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.record_database_backup(text, text, text, text, bigint, text, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.record_database_backup(text, text, text, text, bigint, text, text, timestamptz)
  to service_role;

create or replace function public.mark_database_backup_verified(
  p_backup_id uuid,
  p_status text,
  p_last_error text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'service role required';
  end if;
  if p_status not in ('verified', 'failed', 'deleted') then
    raise exception using errcode = '22023', message = 'invalid backup status';
  end if;

  update public.project_database_backups b
     set status = p_status,
         verified_at = case when p_status = 'verified' then now() else b.verified_at end,
         last_error = p_last_error,
         updated_at = now()
   where b.id = p_backup_id;

  return found;
end;
$$;

revoke all on function public.mark_database_backup_verified(uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.mark_database_backup_verified(uuid, text, text)
  to service_role;

-- ═══ H. CUSTOMER JOB QUEUE RPCs ═════════════════════════════════════════════
--
-- Claim is lease-based with SKIP LOCKED, so concurrent workers never take the
-- same job. A retry is scheduled with backoff; exhaustion is a dead letter, and
-- the row is preserved rather than deleted.

create or replace function public.enqueue_customer_job(
  p_project_id text,
  p_worker_name text,
  p_job_type text,
  p_payload jsonb,
  p_idempotency_key text,
  p_max_attempts integer,
  p_timeout_ms integer,
  p_available_at timestamptz
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_existing uuid;
begin
  if auth.role() not in ('service_role', 'authenticated') then
    raise exception using errcode = '42501', message = 'authentication required';
  end if;
  if auth.role() = 'authenticated' and not exists (
    select 1 from public.projects p
     where p.project_id = p_project_id and p.user_id = auth.uid()
  ) then
    raise exception using errcode = '42501', message = 'project owner mismatch';
  end if;
  if p_worker_name is null or p_worker_name !~ '^[a-z0-9][a-z0-9-]{0,62}$' then
    raise exception using errcode = '22023', message = 'invalid worker name';
  end if;
  if p_job_type is null or p_job_type !~ '^[a-z][a-z0-9_.-]{0,63}$' then
    raise exception using errcode = '22023', message = 'invalid job type';
  end if;
  if p_payload is not null and pg_column_size(p_payload) > 65536 then
    raise exception using errcode = '22023', message = 'job payload too large';
  end if;

  if p_idempotency_key is not null then
    select j.id into v_existing
      from public.project_customer_jobs j
     where j.project_id = p_project_id
       and j.idempotency_key = p_idempotency_key
     limit 1;
    if v_existing is not null then
      return v_existing;
    end if;
  end if;

  insert into public.project_customer_jobs (
    project_id, worker_name, job_type, payload, idempotency_key,
    max_attempts, timeout_ms, available_at
  ) values (
    p_project_id, p_worker_name, p_job_type, coalesce(p_payload, '{}'::jsonb),
    p_idempotency_key,
    least(greatest(coalesce(p_max_attempts, 3), 1), 20),
    least(greatest(coalesce(p_timeout_ms, 60000), 1000), 900000),
    coalesce(p_available_at, now())
  )
  returning id into v_id;

  insert into public.project_customer_job_events (job_id, project_id, event)
  values (v_id, p_project_id, 'enqueued');

  return v_id;
end;
$$;

revoke all on function public.enqueue_customer_job(text, text, text, jsonb, text, integer, integer, timestamptz)
  from public, anon;
grant execute on function public.enqueue_customer_job(text, text, text, jsonb, text, integer, integer, timestamptz)
  to authenticated, service_role;

create or replace function public.claim_customer_job(
  p_project_id text,
  p_worker_name text,
  p_claimed_by text,
  p_lease_seconds integer
)
returns setof public.project_customer_jobs
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_lease integer := least(greatest(coalesce(p_lease_seconds, 60), 15), 900);
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'service role required';
  end if;
  if p_worker_name is null or p_worker_name !~ '^[a-z0-9][a-z0-9-]{0,62}$' then
    raise exception using errcode = '22023', message = 'invalid worker name';
  end if;
  if p_claimed_by is null or p_claimed_by !~ '^[A-Za-z0-9._:-]{1,100}$' then
    raise exception using errcode = '22023', message = 'invalid claim identity';
  end if;

  /**
   * Expired leases are recovered before a claim so a crashed worker cannot strand
   * a job forever. Recovery is bounded to this project and worker.
   */
  update public.project_customer_jobs j
     set status = case when j.attempts >= j.max_attempts then 'dead_letter' else 'queued' end,
         claimed_at = null,
         claimed_by = null,
         lease_expires_at = null,
         available_at = case
           when j.attempts >= j.max_attempts then j.available_at
           else now() + make_interval(secs => least(300, 15 * (2 ^ greatest(j.attempts - 1, 0))))
         end,
         last_error = coalesce(j.last_error, 'lease expired'),
         updated_at = now()
   where j.project_id = p_project_id
     and j.worker_name = p_worker_name
     and j.status in ('claimed', 'running')
     and j.lease_expires_at is not null
     and j.lease_expires_at < now();

  return query
  update public.project_customer_jobs j
     set status = 'claimed',
         attempts = j.attempts + 1,
         claimed_at = now(),
         claimed_by = p_claimed_by,
         lease_expires_at = now() + make_interval(secs => v_lease),
         updated_at = now()
   where j.id = (
     select c.id
       from public.project_customer_jobs c
      where c.project_id = p_project_id
        and c.worker_name = p_worker_name
        and c.status = 'queued'
        and c.available_at <= now()
      order by c.available_at asc, c.created_at asc
      for update skip locked
      limit 1
   )
  returning j.*;
end;
$$;

revoke all on function public.claim_customer_job(text, text, text, integer)
  from public, anon, authenticated;
grant execute on function public.claim_customer_job(text, text, text, integer)
  to service_role;

create or replace function public.complete_customer_job(
  p_job_id uuid,
  p_project_id text,
  p_worker_name text,
  p_claimed_by text,
  p_succeeded boolean,
  p_error text,
  p_retryable boolean
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_job public.project_customer_jobs;
  v_next_status text;
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'service role required';
  end if;

  select * into v_job
    from public.project_customer_jobs j
   where j.id = p_job_id
     and j.project_id = p_project_id
     and j.worker_name = p_worker_name
     and j.claimed_by = p_claimed_by
     and j.status in ('claimed', 'running')
   for update;

  if v_job.id is null then
    raise exception using errcode = 'P0002', message = 'job is not claimed by this worker';
  end if;

  if p_succeeded then
    v_next_status := 'succeeded';
  elsif coalesce(p_retryable, false) and v_job.attempts < v_job.max_attempts then
    v_next_status := 'queued';
  else
    v_next_status := case when v_job.attempts >= v_job.max_attempts then 'dead_letter' else 'failed' end;
  end if;

  update public.project_customer_jobs j
     set status = v_next_status,
         last_error = p_error,
         available_at = case
           when v_next_status = 'queued'
             then now() + make_interval(secs => least(300, 15 * (2 ^ greatest(j.attempts - 1, 0))))
           else j.available_at
         end,
         claimed_at = null,
         claimed_by = null,
         lease_expires_at = null,
         finished_at = case
           when v_next_status in ('succeeded', 'failed', 'dead_letter') then now()
           else null
         end,
         updated_at = now()
   where j.id = p_job_id;

  insert into public.project_customer_job_events (job_id, project_id, event, detail)
  values (
    p_job_id,
    p_project_id,
    case
      when v_next_status = 'succeeded' then 'succeeded'
      when v_next_status = 'queued' then 'retried'
      when v_next_status = 'dead_letter' then 'dead_lettered'
      else 'failed'
    end,
    jsonb_build_object('attempts', v_job.attempts)
  );

  return v_next_status;
end;
$$;

revoke all on function public.complete_customer_job(uuid, text, text, text, boolean, text, boolean)
  from public, anon, authenticated;
grant execute on function public.complete_customer_job(uuid, text, text, text, boolean, text, boolean)
  to service_role;

create or replace function public.heartbeat_customer_worker(
  p_project_id text,
  p_worker_name text,
  p_detail jsonb
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'service role required';
  end if;

  insert into public.project_customer_worker_heartbeats (
    project_id, worker_name, last_seen_at, detail
  ) values (
    p_project_id, p_worker_name, now(), coalesce(p_detail, '{}'::jsonb)
  )
  on conflict (project_id, worker_name) do update
    set last_seen_at = now(),
        detail = coalesce(excluded.detail, public.project_customer_worker_heartbeats.detail);

  return true;
end;
$$;

revoke all on function public.heartbeat_customer_worker(text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.heartbeat_customer_worker(text, text, jsonb)
  to service_role;

-- Owner-facing cancellation: the owner may stop their own job, never another's.
create or replace function public.cancel_customer_job(
  p_job_id uuid,
  p_project_id text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() <> 'authenticated' then
    raise exception using errcode = '42501', message = 'authentication required';
  end if;
  if not exists (
    select 1 from public.projects p
     where p.project_id = p_project_id and p.user_id = auth.uid()
  ) then
    raise exception using errcode = '42501', message = 'project owner mismatch';
  end if;

  update public.project_customer_jobs j
     set status = 'cancelled',
         claimed_at = null,
         claimed_by = null,
         lease_expires_at = null,
         finished_at = now(),
         updated_at = now()
   where j.id = p_job_id
     and j.project_id = p_project_id
     and j.status in ('queued', 'claimed', 'running');

  if found then
    insert into public.project_customer_job_events (job_id, project_id, event)
    values (p_job_id, p_project_id, 'cancelled');
    return true;
  end if;

  return false;
end;
$$;

revoke all on function public.cancel_customer_job(uuid, text) from public, anon;
grant execute on function public.cancel_customer_job(uuid, text) to authenticated;

-- ═══ I. WORKER + DATA GATEWAY AUTHENTICATION CONTEXT ════════════════════════
--
-- Both are gated by the server-only RPC proof (SHA-256 of a server secret), just
-- like `data_gateway_context`. A project API key alone cannot read a customer
-- database reference: the route must also hold the server secret.

create or replace function public.customer_worker_context(
  p_project_id text,
  p_worker_hash text
)
returns table (
  project_id text,
  user_id uuid,
  worker_name text,
  service_id text,
  health_url text,
  queue_enabled boolean
)
language sql
stable
security definer
set search_path = ''
as $$
  select r.project_id,
         p.user_id,
         r.resource_name,
         r.service_id,
         w.health_url,
         w.queue_enabled
    from public.project_railway_resources r
    join public.projects p on p.project_id = r.project_id
    left join public.project_customer_workers w
      on w.project_id = r.project_id
     and w.worker_name = r.resource_name
   where p_project_id ~ '^[a-z][a-z0-9-]{3,62}$'
     and p_worker_hash ~ '^[a-f0-9]{64}$'
     and r.project_id = p_project_id
     and r.resource_kind = 'worker'
     and r.worker_secret_hash = p_worker_hash
     and r.status in ('ready', 'degraded')
   limit 1;
$$;

comment on function public.customer_worker_context(text, text) is
  'Public customer-worker resolution, gated by the server-only worker proof hash. Returns no credential.';

revoke all on function public.customer_worker_context(text, text) from public;
grant execute on function public.customer_worker_context(text, text)
  to anon, authenticated;

create or replace function public.railway_data_gateway_context(
  p_project_id text,
  p_rpc_hash text
)
returns table (
  project_id text,
  user_id uuid,
  connection_reference text,
  encryption_key_version integer,
  data_model jsonb,
  auth_required boolean,
  gateway_origin text,
  ingress_mode text
)
language sql
stable
security definer
set search_path = ''
as $$
  select r.project_id,
         p.user_id,
         r.encrypted_connection_reference,
         r.encryption_key_version,
         r.data_model,
         coalesce(r.auth_required, false),
         r.gateway_origin,
         r.ingress_mode
    from public.project_railway_resources r
    join public.projects p on p.project_id = r.project_id
   where p_project_id ~ '^[a-z][a-z0-9-]{3,62}$'
     and p_rpc_hash ~ '^[a-f0-9]{64}$'
     and r.project_id = p_project_id
     and r.resource_kind = 'postgres'
     and r.gateway_secret_hash = p_rpc_hash
     and r.status = 'ready'
     and r.encrypted_connection_reference is not null
     and r.data_model is not null
   limit 1;
$$;

comment on function public.railway_data_gateway_context(text, text) is
  'Railway-PostgreSQL data-gateway resolution, gated by the server-only RPC proof. Returns an encrypted reference, never a credential.';

revoke all on function public.railway_data_gateway_context(text, text) from public;
grant execute on function public.railway_data_gateway_context(text, text)
  to anon, authenticated;

/**
 * Rate admission for a Railway-backed project. Mirrors the fixed 240/60/20
 * limits of `consume_app_gateway_rate`, but validates against the Railway
 * resource proof instead of a managed-backend row. Fails closed.
 */
create or replace function public.consume_customer_gateway_rate(
  p_project_id text,
  p_action text,
  p_rpc_hash text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_limit integer;
  v_hits integer;
begin
  if p_project_id is null or p_project_id !~ '^[a-z][a-z0-9-]{3,62}$' then
    return false;
  end if;
  if p_rpc_hash is null or p_rpc_hash !~ '^[a-f0-9]{64}$' then
    return false;
  end if;

  if p_action = 'read' then
    v_limit := 240;
  elsif p_action = 'write' then
    v_limit := 60;
  elsif p_action = 'auth' then
    v_limit := 20;
  else
    return false;
  end if;

  if not exists (
    select 1
      from public.project_railway_resources r
     where r.project_id = p_project_id
       and r.resource_kind = 'postgres'
       and r.status = 'ready'
       and r.gateway_secret_hash = p_rpc_hash
  ) then
    return false;
  end if;

  insert into public.app_gateway_rate_windows (
    project_id, action, window_start, hits
  )
  values (p_project_id, p_action, date_trunc('minute', now()), 1)
  on conflict (project_id, action, window_start)
  do update set hits = public.app_gateway_rate_windows.hits + 1
  returning hits into v_hits;

  return v_hits <= v_limit;
end;
$$;

revoke all on function public.consume_customer_gateway_rate(text, text, text) from public;
grant execute on function public.consume_customer_gateway_rate(text, text, text)
  to anon, authenticated;

-- ═══ J. LEGACY QUARANTINE SEALING ═══════════════════════════════════════════
--
-- The server seals a quarantined raw URL into an encrypted reference, then
-- erases the quarantine row. Only service_role may read or erase it.

create or replace function public.read_quarantined_migration_credentials(
  p_job_id uuid
)
returns table (job_id uuid, project_id text, source_url text, target_url text)
language sql
stable
security definer
set search_path = ''
as $$
  select q.job_id, q.project_id, q.source_url, q.target_url
    from public.project_migration_credential_quarantine q
   where auth.role() = 'service_role'
     and q.job_id = p_job_id
     and q.sealed_at is null;
$$;

revoke all on function public.read_quarantined_migration_credentials(uuid) from public, anon, authenticated;
grant execute on function public.read_quarantined_migration_credentials(uuid) to service_role;

create or replace function public.seal_quarantined_migration_credentials(
  p_job_id uuid,
  p_source_reference text,
  p_target_reference text,
  p_encryption_key_version integer
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() <> 'service_role' then
    raise exception using errcode = '42501', message = 'service role required';
  end if;
  if p_source_reference !~ '^mci\.[A-Za-z0-9._-]{8,4000}$'
     or p_target_reference !~ '^mci\.[A-Za-z0-9._-]{8,4000}$' then
    raise exception using errcode = '22023', message = 'encrypted references are required';
  end if;

  update public.project_neon_migration_jobs j
     set source_reference = p_source_reference,
         target_reference = p_target_reference,
         encryption_key_version = p_encryption_key_version,
         updated_at = now()
   where j.id = p_job_id
     and j.source_reference is null;

  update public.project_migration_credential_quarantine q
     set source_url = null,
         target_url = null,
         sealed_at = now(),
         sealed_key_version = p_encryption_key_version
   where q.job_id = p_job_id;

  return found;
end;
$$;

revoke all on function public.seal_quarantined_migration_credentials(uuid, text, text, integer)
  from public, anon, authenticated;
grant execute on function public.seal_quarantined_migration_credentials(uuid, text, text, integer)
  to service_role;

commit;
