-- ═══ GENERATED BACKEND RUNTIME CONTROL PLANE (migration 96) ═════════════════
--
-- ADDITIVE AND NON-DESTRUCTIVE. This migration does not touch E2B previews,
-- customer hosting, generation, credits, payments, snapshots or storage.
--
-- It adds the Mavly-side registry/configuration for the runtime that ALREADY
-- exists as an isolated Railway service (migrations 56/72/76): one row per
-- project, runtime-scoped environment metadata, runtime events, manifest-
-- declared cron jobs, durable webhook registrations and delivery records.
--
-- It is NOT a second deployment engine: provider project/service/deployment ids
-- remain authoritative in `project_deployments`, and `project_runtimes` mirrors
-- them for the control-plane read model.
--
-- Security model:
--   · Everything is owner-scoped through `public.projects` RLS;
--   · authenticated users may SELECT metadata only — env ciphertext and webhook
--     secrets are excluded by column grants;
--   · every write is an owner-checked SECURITY DEFINER RPC, or a service-role-
--     only RPC used by the trusted server/webhook-ingress paths;
--   · no platform credential is stored or returned.
--
-- Status: NOT applied by an agent. The application fails closed with
-- MIGRATION_REQUIRED when these objects are absent.

begin;

-- ── Central runtime limits ──────────────────────────────────────────────────

create table if not exists public.runtime_settings (
  id boolean primary key default true check (id),
  max_cron_jobs_per_project integer not null default 20
    check (max_cron_jobs_per_project between 1 and 100),
  max_webhooks_per_project integer not null default 20
    check (max_webhooks_per_project between 1 and 100),
  max_webhook_attempts integer not null default 5
    check (max_webhook_attempts between 1 and 20),
  event_retention_days integer not null default 30
    check (event_retention_days between 1 and 365),
  max_event_metadata_bytes integer not null default 4096
    check (max_event_metadata_bytes between 256 and 65536),
  updated_at timestamptz not null default now()
);

comment on table public.runtime_settings is
  'Single-row, service-managed limits for the generated backend runtime control plane.';

insert into public.runtime_settings (id) values (true)
on conflict (id) do nothing;

alter table public.runtime_settings enable row level security;

drop policy if exists "runtime_settings_read" on public.runtime_settings;
create policy "runtime_settings_read"
  on public.runtime_settings for select to authenticated using (true);

revoke all on public.runtime_settings from public, anon;
grant select on public.runtime_settings to authenticated, service_role;

-- ── Runtime registry ────────────────────────────────────────────────────────

create table if not exists public.project_runtimes (
  id uuid primary key default gen_random_uuid(),
  project_id text not null unique references public.projects (project_id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  provider text not null default 'railway' check (provider in ('railway')),
  provider_project_id text,
  provider_environment_id text,
  provider_service_id text,
  provider_deployment_id text,
  previous_deployment_id text,
  runtime_url text,
  status text not null default 'not_created'
    check (status in (
      'not_created', 'provisioning', 'building', 'deploying', 'starting',
      'healthy', 'unhealthy', 'stopped', 'failed', 'deleting'
    )),
  framework text
    check (framework is null or framework in ('next-app-router', 'vite-static', 'expo-web')),
  runtime_version text,
  manifest jsonb not null default '{}'::jsonb,
  configuration jsonb not null default '{}'::jsonb,
  health_status text,
  health_checked_at timestamptz,
  last_deployed_at timestamptz,
  error_code text,
  error_summary text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.project_runtimes is
  'Owner-visible runtime registry. Provider ids mirror project_deployments; status is a Mavly projection, not a deployment claim.';

create index if not exists project_runtimes_user_idx on public.project_runtimes (user_id);
create index if not exists project_runtimes_status_idx on public.project_runtimes (status);

alter table public.project_runtimes enable row level security;

drop policy if exists "project_runtimes_select_own" on public.project_runtimes;
create policy "project_runtimes_select_own"
  on public.project_runtimes for select to authenticated
  using (user_id = (select auth.uid()));

revoke all on public.project_runtimes from public, anon;
revoke insert, update, delete on public.project_runtimes from authenticated;
grant select on public.project_runtimes to authenticated, service_role;

-- ── Runtime environment metadata (ciphertext never readable by an owner) ────

create table if not exists public.runtime_environment_variables (
  id uuid primary key default gen_random_uuid(),
  project_id text not null references public.projects (project_id) on delete cascade,
  runtime_id uuid not null references public.project_runtimes (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  key text not null check (key ~ '^[A-Z][A-Z0-9_]{0,127}$'),
  value_ciphertext text not null check (char_length(value_ciphertext) between 16 and 16384),
  visibility text not null default 'secret' check (visibility in ('plain', 'secret')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, key),
  unique (project_id, id)
);

comment on table public.runtime_environment_variables is
  'Runtime-scoped variables. Values are AES-256-GCM ciphertext bound to the owner, project and row; owners see names/visibility only.';
comment on column public.runtime_environment_variables.visibility is
  'The owner-facing classification only. It never weakens encryption or injection rules.';

alter table public.runtime_environment_variables enable row level security;

drop policy if exists "runtime_env_select_own" on public.runtime_environment_variables;
create policy "runtime_env_select_own"
  on public.runtime_environment_variables for select to authenticated
  using (user_id = (select auth.uid()));

revoke all on public.runtime_environment_variables from public, anon;
revoke insert, update, delete on public.runtime_environment_variables from authenticated;
-- ⚠️ Column-level SELECT: the ciphertext is deliberately absent.
grant select (id, project_id, runtime_id, key, visibility, created_at, updated_at)
  on public.runtime_environment_variables to authenticated;
grant select on public.runtime_environment_variables to service_role;

-- ── Runtime events (bounded summaries, never raw logs) ──────────────────────

create table if not exists public.runtime_events (
  id bigint generated by default as identity primary key,
  project_id text not null references public.projects (project_id) on delete cascade,
  runtime_id uuid references public.project_runtimes (id) on delete cascade,
  deployment_id text,
  event_type text not null
    check (event_type in (
      'deploy_requested', 'deploy_started', 'deploy_failed', 'deploy_succeeded',
      'health_check', 'runtime_status', 'cron_run', 'webhook_received',
      'webhook_delivered', 'webhook_failed', 'config_changed', 'lifecycle'
    )),
  severity text not null default 'info' check (severity in ('info', 'warning', 'error')),
  message text not null check (char_length(message) between 1 and 500),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

comment on table public.runtime_events is
  'Bounded, owner-readable runtime lifecycle/execution summaries. Not a provider log stream and never contains a secret or payload.';

create index if not exists runtime_events_project_created_idx
  on public.runtime_events (project_id, created_at desc);
create index if not exists runtime_events_runtime_created_idx
  on public.runtime_events (runtime_id, created_at desc);

alter table public.runtime_events enable row level security;

drop policy if exists "runtime_events_select_own" on public.runtime_events;
create policy "runtime_events_select_own"
  on public.runtime_events for select to authenticated
  using (exists (
    select 1 from public.projects p
    where p.project_id = runtime_events.project_id
      and p.user_id = (select auth.uid())
  ));

revoke all on public.runtime_events from public, anon;
revoke insert, update, delete on public.runtime_events from authenticated;
grant select on public.runtime_events to authenticated, service_role;

-- ── Manifest-declared cron jobs ─────────────────────────────────────────────
--
-- The manifest is the declaration source; these rows are its durable projection.
-- No arbitrary shell command is ever stored — only a validated HTTPS path.

create table if not exists public.runtime_cron_jobs (
  id uuid primary key default gen_random_uuid(),
  project_id text not null references public.projects (project_id) on delete cascade,
  runtime_id uuid not null references public.project_runtimes (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  job_key text not null check (job_key ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  schedule text not null check (char_length(schedule) between 9 and 120),
  timezone text not null check (char_length(timezone) between 1 and 64),
  endpoint text not null
    check (endpoint ~ '^/api/[A-Za-z0-9/_-]*[A-Za-z0-9_-]$' and position('..' in endpoint) = 0),
  enabled boolean not null default true,
  next_run_at timestamptz,
  last_run_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (runtime_id, job_key)
);

comment on table public.runtime_cron_jobs is
  'Validated cron declarations from mavly.runtime.json. Endpoint-only; no shell command is accepted.';

create index if not exists runtime_cron_jobs_due_idx
  on public.runtime_cron_jobs (enabled, next_run_at);

alter table public.runtime_cron_jobs enable row level security;

drop policy if exists "runtime_cron_jobs_select_own" on public.runtime_cron_jobs;
create policy "runtime_cron_jobs_select_own"
  on public.runtime_cron_jobs for select to authenticated
  using (user_id = (select auth.uid()));

revoke all on public.runtime_cron_jobs from public, anon;
revoke insert, update, delete on public.runtime_cron_jobs from authenticated;
grant select on public.runtime_cron_jobs to authenticated, service_role;

create table if not exists public.runtime_cron_executions (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.runtime_cron_jobs (id) on delete cascade,
  project_id text not null references public.projects (project_id) on delete cascade,
  scheduled_for timestamptz not null,
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  status text not null default 'running'
    check (status in ('running', 'succeeded', 'failed', 'skipped')),
  attempt integer not null default 1 check (attempt between 1 and 20),
  response_code integer,
  error_summary text check (error_summary is null or char_length(error_summary) <= 300),
  created_at timestamptz not null default now(),
  unique (job_id, scheduled_for)
);

comment on table public.runtime_cron_executions is
  'Execution history for a manifest cron job. Automatic scheduling is not claimed unless a scheduler tick is deployed.';

create index if not exists runtime_cron_executions_job_idx
  on public.runtime_cron_executions (job_id, started_at desc);

alter table public.runtime_cron_executions enable row level security;

drop policy if exists "runtime_cron_executions_select_own" on public.runtime_cron_executions;
create policy "runtime_cron_executions_select_own"
  on public.runtime_cron_executions for select to authenticated
  using (exists (
    select 1 from public.projects p
    where p.project_id = runtime_cron_executions.project_id
      and p.user_id = (select auth.uid())
  ));

revoke all on public.runtime_cron_executions from public, anon;
revoke insert, update, delete on public.runtime_cron_executions from authenticated;
grant select on public.runtime_cron_executions to authenticated, service_role;

-- ── Webhook registrations and deliveries ────────────────────────────────────

create table if not exists public.runtime_webhooks (
  id uuid primary key default gen_random_uuid(),
  project_id text not null references public.projects (project_id) on delete cascade,
  runtime_id uuid not null references public.project_runtimes (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  webhook_key text not null unique default encode(gen_random_bytes(18), 'hex'),
  endpoint text not null
    check (endpoint ~ '^/api/[A-Za-z0-9/_-]*[A-Za-z0-9_-]$' and position('..' in endpoint) = 0),
  secret_ciphertext text not null check (char_length(secret_ciphertext) between 16 and 16384),
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

comment on table public.runtime_webhooks is
  'Per-project webhook ingress. The secret is ciphertext bound to the owner/project/row and never returned in a list.';

create index if not exists runtime_webhooks_project_idx
  on public.runtime_webhooks (project_id);

alter table public.runtime_webhooks enable row level security;

drop policy if exists "runtime_webhooks_select_own" on public.runtime_webhooks;
create policy "runtime_webhooks_select_own"
  on public.runtime_webhooks for select to authenticated
  using (user_id = (select auth.uid()));

revoke all on public.runtime_webhooks from public, anon;
revoke insert, update, delete on public.runtime_webhooks from authenticated;
-- ⚠️ The secret ciphertext and the resolution key are server-side only for the
-- mutation path; owners need the key to configure their sender, so it is exposed
-- as metadata but never the secret.
grant select (id, project_id, runtime_id, webhook_key, endpoint, enabled, created_at, updated_at)
  on public.runtime_webhooks to authenticated;
grant select on public.runtime_webhooks to service_role;

create table if not exists public.runtime_webhook_deliveries (
  id uuid primary key default gen_random_uuid(),
  webhook_id uuid not null references public.runtime_webhooks (id) on delete cascade,
  project_id text not null references public.projects (project_id) on delete cascade,
  event_id text check (event_id is null or char_length(event_id) <= 200),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 128),
  payload_sha256 text not null check (payload_sha256 ~ '^[a-f0-9]{64}$'),
  status text not null default 'received'
    check (status in ('received', 'delivering', 'delivered', 'failed', 'dead')),
  attempt integer not null default 0 check (attempt between 0 and 20),
  response_code integer,
  error_summary text check (error_summary is null or char_length(error_summary) <= 300),
  received_at timestamptz not null default now(),
  delivered_at timestamptz,
  updated_at timestamptz not null default now(),
  unique (webhook_id, idempotency_key)
);

comment on table public.runtime_webhook_deliveries is
  'Durable webhook delivery records. A payload body is never stored: only its SHA-256 and outcome.';

create index if not exists runtime_webhook_deliveries_webhook_idx
  on public.runtime_webhook_deliveries (webhook_id, received_at desc);
create index if not exists runtime_webhook_deliveries_project_idx
  on public.runtime_webhook_deliveries (project_id, received_at desc);

alter table public.runtime_webhook_deliveries enable row level security;

drop policy if exists "runtime_webhook_deliveries_select_own" on public.runtime_webhook_deliveries;
create policy "runtime_webhook_deliveries_select_own"
  on public.runtime_webhook_deliveries for select to authenticated
  using (exists (
    select 1 from public.projects p
    where p.project_id = runtime_webhook_deliveries.project_id
      and p.user_id = (select auth.uid())
  ));

revoke all on public.runtime_webhook_deliveries from public, anon;
revoke insert, update, delete on public.runtime_webhook_deliveries from authenticated;
grant select on public.runtime_webhook_deliveries to authenticated, service_role;

-- ── Shared owner check ──────────────────────────────────────────────────────

create or replace function public.runtime_caller_owns_project(p_project_id text)
returns boolean
language plpgsql stable security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if coalesce(auth.role(), '') = 'service_role' then
    return true;
  end if;
  if p_project_id is null or v_uid is null then
    return false;
  end if;
  return exists (
    select 1 from public.projects p
    where p.project_id = p_project_id and p.user_id = v_uid
  );
end;
$$;

revoke all on function public.runtime_caller_owns_project(text) from public, anon;
grant execute on function public.runtime_caller_owns_project(text)
  to authenticated, service_role;

-- ── Registry projection (trusted server only) ───────────────────────────────

create or replace function public.sync_project_runtime(
  p_project_id text,
  p_provider_project_id text,
  p_provider_environment_id text,
  p_provider_service_id text,
  p_provider_deployment_id text,
  p_previous_deployment_id text,
  p_runtime_url text,
  p_status text,
  p_framework text,
  p_manifest jsonb,
  p_health_status text,
  p_error_code text,
  p_error_summary text
)
returns public.project_runtimes
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_row public.project_runtimes;
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and not public.runtime_caller_owns_project(p_project_id) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;
  if p_status not in (
    'not_created', 'provisioning', 'building', 'deploying', 'starting',
    'healthy', 'unhealthy', 'stopped', 'failed', 'deleting'
  ) then
    raise exception 'RUNTIME_INVALID_STATUS' using errcode = '22023';
  end if;
  if p_framework is not null
     and p_framework not in ('next-app-router', 'vite-static', 'expo-web') then
    raise exception 'RUNTIME_INVALID_FRAMEWORK' using errcode = '22023';
  end if;
  if p_runtime_url is not null and p_runtime_url !~ '^https://' then
    raise exception 'RUNTIME_INVALID_URL' using errcode = '22023';
  end if;

  select user_id into v_uid from public.projects where project_id = p_project_id;
  if v_uid is null then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;

  insert into public.project_runtimes (
    project_id, user_id, provider, provider_project_id, provider_environment_id,
    provider_service_id, provider_deployment_id, previous_deployment_id,
    runtime_url, status, framework, manifest, health_status,
    health_checked_at, last_deployed_at, error_code, error_summary, updated_at
  )
  values (
    p_project_id, v_uid, 'railway', p_provider_project_id, p_provider_environment_id,
    p_provider_service_id, p_provider_deployment_id, p_previous_deployment_id,
    p_runtime_url, p_status, p_framework, coalesce(p_manifest, '{}'::jsonb),
    p_health_status,
    case when p_health_status is null then null else now() end,
    case when p_status in ('deploying', 'healthy') then now() else null end,
    p_error_code, p_error_summary, now()
  )
  on conflict (project_id) do update set
    provider_project_id = coalesce(excluded.provider_project_id, project_runtimes.provider_project_id),
    provider_environment_id = coalesce(excluded.provider_environment_id, project_runtimes.provider_environment_id),
    provider_service_id = coalesce(excluded.provider_service_id, project_runtimes.provider_service_id),
    provider_deployment_id = coalesce(excluded.provider_deployment_id, project_runtimes.provider_deployment_id),
    previous_deployment_id = coalesce(excluded.previous_deployment_id, project_runtimes.previous_deployment_id),
    runtime_url = coalesce(excluded.runtime_url, project_runtimes.runtime_url),
    status = excluded.status,
    framework = coalesce(excluded.framework, project_runtimes.framework),
    manifest = excluded.manifest,
    health_status = excluded.health_status,
    health_checked_at = coalesce(excluded.health_checked_at, project_runtimes.health_checked_at),
    last_deployed_at = coalesce(excluded.last_deployed_at, project_runtimes.last_deployed_at),
    error_code = excluded.error_code,
    error_summary = excluded.error_summary,
    updated_at = now()
  returning * into v_row;

  return v_row;
end;
$$;

comment on function public.sync_project_runtime(text, text, text, text, text, text, text, text, text, jsonb, text, text, text) is
  'Trusted server projection of runtime state. Re-checks project ownership; provider ids are mirrored, never browser-supplied.';

revoke all on function public.sync_project_runtime(text, text, text, text, text, text, text, text, text, jsonb, text, text, text)
  from public, anon, authenticated;
-- Service-role only: provider ids/status are trusted server projections and must
-- never be settable by a browser, even for the caller's own project.
grant execute on function public.sync_project_runtime(text, text, text, text, text, text, text, text, text, jsonb, text, text, text)
  to service_role;

-- ── Events ──────────────────────────────────────────────────────────────────

create or replace function public.record_runtime_event(
  p_project_id text,
  p_runtime_id uuid,
  p_deployment_id text,
  p_event_type text,
  p_severity text,
  p_message text,
  p_metadata jsonb
)
returns bigint
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_id bigint;
  v_settings public.runtime_settings%rowtype;
begin
  if not public.runtime_caller_owns_project(p_project_id) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;
  select * into v_settings from public.runtime_settings where id;
  if p_event_type not in (
    'deploy_requested', 'deploy_started', 'deploy_failed', 'deploy_succeeded',
    'health_check', 'runtime_status', 'cron_run', 'webhook_received',
    'webhook_delivered', 'webhook_failed', 'config_changed', 'lifecycle'
  ) then
    raise exception 'RUNTIME_INVALID_EVENT' using errcode = '22023';
  end if;
  if p_severity not in ('info', 'warning', 'error') then
    raise exception 'RUNTIME_INVALID_SEVERITY' using errcode = '22023';
  end if;
  if p_message is null or char_length(p_message) not between 1 and 500 then
    raise exception 'RUNTIME_INVALID_MESSAGE' using errcode = '22023';
  end if;
  if octet_length(coalesce(p_metadata, '{}'::jsonb)::text) > v_settings.max_event_metadata_bytes then
    raise exception 'RUNTIME_METADATA_TOO_LARGE' using errcode = '22023';
  end if;

  insert into public.runtime_events (
    project_id, runtime_id, deployment_id, event_type, severity, message, metadata
  )
  values (
    p_project_id, p_runtime_id, p_deployment_id, p_event_type, p_severity,
    p_message, coalesce(p_metadata, '{}'::jsonb)
  )
  returning id into v_id;
  return v_id;
end;
$$;

revoke all on function public.record_runtime_event(text, uuid, text, text, text, text, jsonb)
  from public, anon;
grant execute on function public.record_runtime_event(text, uuid, text, text, text, text, jsonb)
  to authenticated, service_role;

-- ── Environment variables ───────────────────────────────────────────────────

create or replace function public.upsert_runtime_env(
  p_project_id text,
  p_runtime_id uuid,
  p_key text,
  p_ciphertext text,
  p_visibility text
)
returns uuid
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_id uuid;
begin
  if not public.runtime_caller_owns_project(p_project_id) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;
  if v_uid is null then
    raise exception 'RUNTIME_UNAUTHENTICATED' using errcode = '42501';
  end if;
  if p_key is null or p_key !~ '^[A-Z][A-Z0-9_]{0,127}$' then
    raise exception 'RUNTIME_ENV_KEY_INVALID' using errcode = '22023';
  end if;
  if p_ciphertext is null or char_length(p_ciphertext) not between 16 and 16384 then
    raise exception 'RUNTIME_ENV_VALUE_INVALID' using errcode = '22023';
  end if;
  if p_visibility not in ('plain', 'secret') then
    raise exception 'RUNTIME_ENV_VISIBILITY_INVALID' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.project_runtimes r
    where r.id = p_runtime_id and r.project_id = p_project_id and r.user_id = v_uid
  ) then
    raise exception 'RUNTIME_NOT_FOUND' using errcode = '42501';
  end if;

  insert into public.runtime_environment_variables (
    project_id, runtime_id, user_id, key, value_ciphertext, visibility
  )
  values (p_project_id, p_runtime_id, v_uid, p_key, p_ciphertext, p_visibility)
  on conflict (project_id, key) do update set
    value_ciphertext = excluded.value_ciphertext,
    visibility = excluded.visibility,
    runtime_id = excluded.runtime_id,
    updated_at = now()
  returning id into v_id;
  return v_id;
end;
$$;

revoke all on function public.upsert_runtime_env(text, uuid, text, text, text)
  from public, anon;
grant execute on function public.upsert_runtime_env(text, uuid, text, text, text)
  to authenticated, service_role;

create or replace function public.delete_runtime_env(p_id uuid)
returns boolean
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_deleted integer;
begin
  delete from public.runtime_environment_variables
  where id = p_id and user_id = v_uid;
  get diagnostics v_deleted = row_count;
  return v_deleted > 0;
end;
$$;

revoke all on function public.delete_runtime_env(uuid) from public, anon;
grant execute on function public.delete_runtime_env(uuid)
  to authenticated, service_role;

-- ── Cron jobs ───────────────────────────────────────────────────────────────

create or replace function public.sync_runtime_cron_jobs(
  p_project_id text,
  p_runtime_id uuid,
  p_jobs jsonb
)
returns integer
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_job jsonb;
  v_keep text[] := '{}'::text[];
  v_settings public.runtime_settings%rowtype;
  v_count integer;
begin
  if not public.runtime_caller_owns_project(p_project_id) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;
  if v_uid is null then
    raise exception 'RUNTIME_UNAUTHENTICATED' using errcode = '42501';
  end if;
  if p_jobs is null or jsonb_typeof(p_jobs) <> 'array' then
    raise exception 'RUNTIME_CRON_INVALID' using errcode = '22023';
  end if;
  select * into v_settings from public.runtime_settings where id;
  if jsonb_array_length(p_jobs) > v_settings.max_cron_jobs_per_project then
    raise exception 'RUNTIME_CRON_LIMIT' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.project_runtimes r
    where r.id = p_runtime_id and r.project_id = p_project_id and r.user_id = v_uid
  ) then
    raise exception 'RUNTIME_NOT_FOUND' using errcode = '42501';
  end if;

  for v_job in select * from jsonb_array_elements(p_jobs) loop
    if coalesce(v_job->>'id', '') !~ '^[a-z0-9][a-z0-9-]{0,63}$'
       or coalesce(v_job->>'schedule', '') = ''
       or coalesce(v_job->>'timezone', '') = ''
       or coalesce(v_job->>'endpoint', '') !~ '^/api/[A-Za-z0-9/_-]*[A-Za-z0-9_-]$'
       or position('..' in coalesce(v_job->>'endpoint', '')) <> 0 then
      raise exception 'RUNTIME_CRON_INVALID' using errcode = '22023';
    end if;

    insert into public.runtime_cron_jobs (
      project_id, runtime_id, user_id, job_key, schedule, timezone, endpoint, enabled
    )
    values (
      p_project_id, p_runtime_id, v_uid, v_job->>'id', v_job->>'schedule',
      v_job->>'timezone', v_job->>'endpoint',
      coalesce((v_job->>'enabled')::boolean, true)
    )
    on conflict (runtime_id, job_key) do update set
      schedule = excluded.schedule,
      timezone = excluded.timezone,
      endpoint = excluded.endpoint,
      enabled = excluded.enabled,
      next_run_at = case
        when coalesce(v_job->>'nextRunAt', '') = '' then runtime_cron_jobs.next_run_at
        else (v_job->>'nextRunAt')::timestamptz
      end,
      updated_at = now();

    v_keep := array_append(v_keep, v_job->>'id');
  end loop;

  -- Jobs removed from the manifest are disabled, never silently executed.
  update public.runtime_cron_jobs
  set enabled = false, updated_at = now()
  where runtime_id = p_runtime_id
    and not (job_key = any(v_keep));

  select count(*) into v_count from public.runtime_cron_jobs
  where runtime_id = p_runtime_id and enabled;
  return v_count;
end;
$$;

revoke all on function public.sync_runtime_cron_jobs(text, uuid, jsonb)
  from public, anon;
grant execute on function public.sync_runtime_cron_jobs(text, uuid, jsonb)
  to authenticated, service_role;

create or replace function public.set_runtime_cron_enabled(p_id uuid, p_enabled boolean)
returns boolean
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_updated integer;
begin
  update public.runtime_cron_jobs
  set enabled = p_enabled, updated_at = now()
  where id = p_id and user_id = v_uid;
  get diagnostics v_updated = row_count;
  return v_updated > 0;
end;
$$;

revoke all on function public.set_runtime_cron_enabled(uuid, boolean) from public, anon;
grant execute on function public.set_runtime_cron_enabled(uuid, boolean)
  to authenticated, service_role;

create or replace function public.begin_runtime_cron_execution(
  p_job_id uuid,
  p_scheduled_for timestamptz
)
returns uuid
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_job public.runtime_cron_jobs%rowtype;
  v_id uuid;
begin
  select * into v_job from public.runtime_cron_jobs where id = p_job_id;
  if not found or v_job.user_id <> v_uid then
    raise exception 'RUNTIME_CRON_NOT_FOUND' using errcode = '42501';
  end if;
  if not v_job.enabled then
    raise exception 'RUNTIME_CRON_DISABLED' using errcode = 'P0001';
  end if;

  insert into public.runtime_cron_executions (
    job_id, project_id, scheduled_for, status, attempt
  )
  values (p_job_id, v_job.project_id, coalesce(p_scheduled_for, now()), 'running', 1)
  returning id into v_id;

  update public.runtime_cron_jobs
  set last_run_at = now(), updated_at = now()
  where id = p_job_id;
  return v_id;
end;
$$;

revoke all on function public.begin_runtime_cron_execution(uuid, timestamptz) from public, anon;
grant execute on function public.begin_runtime_cron_execution(uuid, timestamptz)
  to authenticated, service_role;

create or replace function public.complete_runtime_cron_execution(
  p_id uuid,
  p_status text,
  p_response_code integer,
  p_error_summary text
)
returns boolean
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_updated integer;
begin
  if p_status not in ('succeeded', 'failed', 'skipped') then
    raise exception 'RUNTIME_CRON_INVALID_STATUS' using errcode = '22023';
  end if;
  update public.runtime_cron_executions e
  set status = p_status,
      completed_at = now(),
      response_code = p_response_code,
      error_summary = left(p_error_summary, 300)
  where e.id = p_id
    and exists (
      select 1 from public.runtime_cron_jobs j
      where j.id = e.job_id and j.user_id = v_uid
    );
  get diagnostics v_updated = row_count;
  return v_updated > 0;
end;
$$;

revoke all on function public.complete_runtime_cron_execution(uuid, text, integer, text)
  from public, anon;
grant execute on function public.complete_runtime_cron_execution(uuid, text, integer, text)
  to authenticated, service_role;

-- ── Webhooks ────────────────────────────────────────────────────────────────

create or replace function public.register_runtime_webhook(
  p_project_id text,
  p_runtime_id uuid,
  p_endpoint text,
  p_secret_ciphertext text,
  p_id uuid default null
)
returns jsonb
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_row public.runtime_webhooks;
  v_settings public.runtime_settings%rowtype;
begin
  if not public.runtime_caller_owns_project(p_project_id) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;
  if v_uid is null then
    raise exception 'RUNTIME_UNAUTHENTICATED' using errcode = '42501';
  end if;
  if p_endpoint is null
     or p_endpoint !~ '^/api/[A-Za-z0-9/_-]*[A-Za-z0-9_-]$'
     or position('..' in p_endpoint) <> 0 then
    raise exception 'RUNTIME_WEBHOOK_PATH_INVALID' using errcode = '22023';
  end if;
  if p_secret_ciphertext is null
     or char_length(p_secret_ciphertext) not between 16 and 16384 then
    raise exception 'RUNTIME_WEBHOOK_SECRET_INVALID' using errcode = '22023';
  end if;
  select * into v_settings from public.runtime_settings where id;
  if (select count(*) from public.runtime_webhooks w where w.project_id = p_project_id)
     >= v_settings.max_webhooks_per_project then
    raise exception 'RUNTIME_WEBHOOK_LIMIT' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.project_runtimes r
    where r.id = p_runtime_id and r.project_id = p_project_id and r.user_id = v_uid
  ) then
    raise exception 'RUNTIME_NOT_FOUND' using errcode = '42501';
  end if;

  insert into public.runtime_webhooks (
    id, project_id, runtime_id, user_id, endpoint, secret_ciphertext
  )
  values (
    coalesce(p_id, gen_random_uuid()), p_project_id, p_runtime_id, v_uid,
    p_endpoint, p_secret_ciphertext
  )
  returning * into v_row;
  -- Never return the ciphertext from an owner-granted RPC.
  return jsonb_build_object(
    'id', v_row.id,
    'webhook_key', v_row.webhook_key,
    'endpoint', v_row.endpoint,
    'enabled', v_row.enabled,
    'created_at', v_row.created_at
  );
end;
$$;

revoke all on function public.register_runtime_webhook(text, uuid, text, text, uuid)
  from public, anon;
grant execute on function public.register_runtime_webhook(text, uuid, text, text, uuid)
  to authenticated, service_role;

create or replace function public.delete_runtime_webhook(p_id uuid)
returns boolean
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_deleted integer;
begin
  delete from public.runtime_webhooks where id = p_id and user_id = v_uid;
  get diagnostics v_deleted = row_count;
  return v_deleted > 0;
end;
$$;

revoke all on function public.delete_runtime_webhook(uuid) from public, anon;
grant execute on function public.delete_runtime_webhook(uuid)
  to authenticated, service_role;

-- Public ingress resolution. Service-role only: it returns ciphertext, which may
-- only be decrypted inside the trusted server path and never leaves it.
create or replace function public.resolve_runtime_webhook(p_key text)
returns public.runtime_webhooks
language plpgsql stable security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.runtime_webhooks;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'RUNTIME_SERVICE_ONLY' using errcode = '42501';
  end if;
  if p_key is null or p_key !~ '^[a-f0-9]{16,64}$' then
    return null;
  end if;
  select * into v_row from public.runtime_webhooks where webhook_key = p_key;
  return v_row;
end;
$$;

revoke all on function public.resolve_runtime_webhook(text) from public, anon, authenticated;
grant execute on function public.resolve_runtime_webhook(text) to service_role;

create or replace function public.record_runtime_webhook_delivery(
  p_webhook_id uuid,
  p_project_id text,
  p_event_id text,
  p_idempotency_key text,
  p_payload_sha256 text
)
returns public.runtime_webhook_deliveries
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.runtime_webhook_deliveries;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'RUNTIME_SERVICE_ONLY' using errcode = '42501';
  end if;
  if p_idempotency_key is null or char_length(p_idempotency_key) not between 1 and 128
     or p_payload_sha256 is null or p_payload_sha256 !~ '^[a-f0-9]{64}$' then
    raise exception 'RUNTIME_DELIVERY_INVALID' using errcode = '22023';
  end if;

  insert into public.runtime_webhook_deliveries (
    webhook_id, project_id, event_id, idempotency_key, payload_sha256, status
  )
  values (p_webhook_id, p_project_id, left(p_event_id, 200), p_idempotency_key, p_payload_sha256, 'received')
  on conflict (webhook_id, idempotency_key) do nothing
  returning * into v_row;

  if v_row.id is null then
    select * into v_row from public.runtime_webhook_deliveries
    where webhook_id = p_webhook_id and idempotency_key = p_idempotency_key;
  end if;
  return v_row;
end;
$$;

revoke all on function public.record_runtime_webhook_delivery(uuid, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.record_runtime_webhook_delivery(uuid, text, text, text, text)
  to service_role;

create or replace function public.complete_runtime_webhook_delivery(
  p_id uuid,
  p_status text,
  p_attempt integer,
  p_response_code integer,
  p_error_summary text
)
returns boolean
language plpgsql security definer
set search_path = public, pg_temp
as $$
declare
  v_updated integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'RUNTIME_SERVICE_ONLY' using errcode = '42501';
  end if;
  if p_status not in ('delivering', 'delivered', 'failed', 'dead') then
    raise exception 'RUNTIME_DELIVERY_INVALID' using errcode = '22023';
  end if;
  update public.runtime_webhook_deliveries
  set status = p_status,
      attempt = greatest(attempt, coalesce(p_attempt, attempt)),
      response_code = p_response_code,
      error_summary = left(p_error_summary, 300),
      delivered_at = case when p_status = 'delivered' then now() else delivered_at end,
      updated_at = now()
  where id = p_id;
  get diagnostics v_updated = row_count;
  return v_updated > 0;
end;
$$;

revoke all on function public.complete_runtime_webhook_delivery(uuid, text, integer, integer, text)
  from public, anon, authenticated;
grant execute on function public.complete_runtime_webhook_delivery(uuid, text, integer, integer, text)
  to service_role;

-- ── Schema marker ───────────────────────────────────────────────────────────

create or replace function public.backend_runtime_schema_version()
returns integer
language sql stable
set search_path = public, pg_temp
as $$ select 96; $$;

revoke all on function public.backend_runtime_schema_version() from public, anon;
grant execute on function public.backend_runtime_schema_version()
  to authenticated, service_role;

commit;
