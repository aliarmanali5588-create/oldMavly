-- ═══════════════════════════════════════════════════════════════════════════
-- 77 — DEPLOYMENT SURFACE
-- ═══════════════════════════════════════════════════════════════════════════
--
-- Adds the durable state the unified deployment surface needs on top of the
-- existing Railway hosting pipeline:
--
--   · hosting_deployment_attempts gains `deploy_trigger`, `environment` and
--     `manifest` — what started a deployment, which environment it targets, and
--     the immutable description of what it deployed.
--   · hosting_deployment_events — an append-only, bounded event log per attempt.
--   · hosting_deployment_environments — the per-project environment registry.
--   · hosting_deployment_usage — per-project deployment counters.
--
-- ── WHAT THIS MIGRATION DELIBERATELY DOES NOT DO ────────────────────────────
--
-- ⚠️ IT DOES NOT TOUCH `begin_hosting_attempt`, `advance_hosting_attempt`,
-- `apply_hosting_attempt_result`, or the unique index
-- `hosting_deployment_attempts_commit_idx`.
--
-- Those are the live publish path. `begin_hosting_attempt` relies on
-- `on conflict (project_id, source_commit_sha)` matching that exact index; changing
-- the index without changing the function in the same instant would break every
-- publish. This migration is additive and safe to apply while the current
-- application version is still serving, which is only true if those stay untouched.
--
-- ⚠️ CONSEQUENCE, STATED PLAINLY: the unique key is (project_id, source_commit_sha),
-- so the SAME commit cannot be deployed to two environments at once. A preview of a
-- commit already deployed to production is refused by that key. Lifting it requires
-- replacing the index AND `begin_hosting_attempt` together, coordinated with an
-- application rollout — a separate, forward-only change that must not be smuggled
-- into an additive migration. Until then, preview environments deploy a distinct
-- commit, which is the normal case.
--
-- ── EVERY COLUMN IS NULLABLE OR DEFAULTED ───────────────────────────────────
--
-- Existing rows predate these columns. `deploy_trigger` defaults to 'publish' and
-- `environment` to 'production' because that is what every existing row actually
-- was: the publish pipeline deployed into the production environment.

-- ═══ Attempt columns ════════════════════════════════════════════════════════

-- `trigger` is a reserved word in SQL, so the column is `deploy_trigger`.
-- Without this, history cannot distinguish a rollback from a fresh publish, and
-- the UI would have to guess — which it must never do.
alter table public.hosting_deployment_attempts
  add column if not exists deploy_trigger text not null default 'publish';

alter table public.hosting_deployment_attempts
  drop constraint if exists hosting_deployment_attempts_trigger_check;
alter table public.hosting_deployment_attempts
  add constraint hosting_deployment_attempts_trigger_check
  check (deploy_trigger in ('publish', 'rollback', 'redeploy', 'restart'));

-- Which environment this attempt targets. Existing rows are production because
-- that is the only environment the publish pipeline ever created.
alter table public.hosting_deployment_attempts
  add column if not exists environment text not null default 'production';

alter table public.hosting_deployment_attempts
  drop constraint if exists hosting_deployment_attempts_environment_check;
alter table public.hosting_deployment_attempts
  add constraint hosting_deployment_attempts_environment_check
  check (environment in ('preview', 'staging', 'production'));

-- The immutable manifest: framework, commands, source hash, file count, bytes.
-- Stored as jsonb because it is read as a whole document and never queried by
-- field. The shape check keeps a malformed manifest out of the table entirely.
alter table public.hosting_deployment_attempts
  add column if not exists manifest jsonb;

alter table public.hosting_deployment_attempts
  drop constraint if exists hosting_deployment_attempts_manifest_shape;
alter table public.hosting_deployment_attempts
  add constraint hosting_deployment_attempts_manifest_shape
  check (
    manifest is null
    or (
      jsonb_typeof(manifest) = 'object'
      and manifest ? 'version'
      and manifest ? 'sourceHash'
      and manifest ? 'framework'
      and (manifest ->> 'version') = '1'
      and (manifest ->> 'sourceHash') ~ '^[a-f0-9]{64}$'
      and length(manifest ->> 'framework') between 1 and 64
    )
  );

comment on column public.hosting_deployment_attempts.deploy_trigger is
  'What started this attempt: publish, rollback, redeploy or restart. Never inferred from attempt count.';
comment on column public.hosting_deployment_attempts.environment is
  'Target environment. Existing rows are production because that is all the publish pipeline created.';
comment on column public.hosting_deployment_attempts.manifest is
  'Immutable description of what was deployed (framework, commands, source hash). Computed once, never recomputed.';

-- History is read newest-first per project, filtered by environment.
create index if not exists hosting_deployment_attempts_env_idx
  on public.hosting_deployment_attempts (project_id, environment, started_at desc);

-- ═══ Event log ══════════════════════════════════════════════════════════════
--
-- Append-only. One row per state change or notable provider observation.
--
-- ⚠️ THIS IS NOT A LOG DUMP. Provider build/runtime logs stay with the provider;
-- this table holds bounded, redacted, structured events — "the build failed with
-- this code", not ten thousand lines of npm output. A table that grows with build
-- output is a table nobody can afford.

create table if not exists public.hosting_deployment_events (
  id bigint generated always as identity primary key,
  project_id text not null references public.projects (project_id) on delete cascade,
  attempt_id uuid references public.hosting_deployment_attempts (id) on delete cascade,
  owner_id uuid not null,
  kind text not null check (kind in (
    'state_change', 'provider_observation', 'failure', 'recovery',
    'domain', 'certificate', 'health', 'control', 'usage'
  )),
  -- The lifecycle the attempt moved to, when this event is a state change.
  lifecycle text,
  -- Short, redacted, human-readable summary. Never a raw provider payload.
  summary text,
  -- Structured detail. Bounded by the write RPC, never a log body.
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint hosting_deployment_events_summary_shape check (
    summary is null or length(summary) <= 500
  ),
  constraint hosting_deployment_events_detail_shape check (
    jsonb_typeof(detail) = 'object'
    and length(detail::text) <= 8192
  )
);

comment on table public.hosting_deployment_events is
  'Append-only, bounded deployment event log. Structured events only — provider log bodies are never stored here.';

create index if not exists hosting_deployment_events_project_idx
  on public.hosting_deployment_events (project_id, created_at desc);

create index if not exists hosting_deployment_events_attempt_idx
  on public.hosting_deployment_events (attempt_id, created_at desc);

alter table public.hosting_deployment_events enable row level security;

drop policy if exists hosting_deployment_events_select_owner
  on public.hosting_deployment_events;
create policy hosting_deployment_events_select_owner
  on public.hosting_deployment_events
  for select
  to authenticated
  using (exists (
    select 1
      from public.projects p
     where p.project_id = hosting_deployment_events.project_id
       and p.user_id = (select auth.uid())
  ));

-- Owner may read their own events. Only the service role writes them.
revoke all on public.hosting_deployment_events from public, anon, authenticated;
grant select on public.hosting_deployment_events to authenticated;

-- ═══ Environment registry ═══════════════════════════════════════════════════
--
-- One row per (project, environment). Production is the row the publish pipeline
-- already created; preview and staging are created on demand and reused.
--
-- ⚠️ `provider_environment_id` is SERVER-DERIVED. It is written by a service-role
-- RPC after the provider returns it, never accepted from a client. A client that
-- could name a provider environment id could target another project's environment.

create table if not exists public.hosting_deployment_environments (
  id uuid primary key default gen_random_uuid(),
  project_id text not null references public.projects (project_id) on delete cascade,
  owner_id uuid not null,
  environment text not null check (environment in ('preview', 'staging', 'production')),
  provider text not null default 'railway' check (provider in ('railway')),
  provider_environment_id text,
  provider_service_id text,
  -- The deployment currently serving this environment.
  active_attempt_id uuid references public.hosting_deployment_attempts (id) on delete set null,
  url text,
  -- Set when the environment was cloned from another, so the inherited-secret
  -- trade-off is recorded rather than implied.
  cloned_from_environment text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (project_id, environment),
  constraint hosting_deployment_environments_url_shape check (
    url is null or (length(url) <= 2048 and url ~ '^https://')
  )
);

comment on table public.hosting_deployment_environments is
  'Per-project deployment environment registry. provider_environment_id is server-derived, never client-supplied.';

create index if not exists hosting_deployment_environments_project_idx
  on public.hosting_deployment_environments (project_id, environment);

alter table public.hosting_deployment_environments enable row level security;

drop policy if exists hosting_deployment_environments_select_owner
  on public.hosting_deployment_environments;
create policy hosting_deployment_environments_select_owner
  on public.hosting_deployment_environments
  for select
  to authenticated
  using (exists (
    select 1
      from public.projects p
     where p.project_id = hosting_deployment_environments.project_id
       and p.user_id = (select auth.uid())
  ));

revoke all on public.hosting_deployment_environments from public, anon, authenticated;
grant select on public.hosting_deployment_environments to authenticated;

-- ═══ Usage counters ═════════════════════════════════════════════════════════
--
-- Per-project, per-day deployment counters.
--
-- ⚠️ COUNTS AND DURATIONS ONLY. Railway's public API exposes no per-deployment
-- cost, so there is no cost column here. A zero would be a lie and a null would
-- be unreadable; the absence of the column is the honest answer, and the UI says
-- "cost is not reported by the provider".

create table if not exists public.hosting_deployment_usage (
  project_id text not null references public.projects (project_id) on delete cascade,
  owner_id uuid not null,
  usage_date date not null default current_date,
  environment text not null default 'production'
    check (environment in ('preview', 'staging', 'production')),
  deployments_started integer not null default 0 check (deployments_started >= 0),
  deployments_succeeded integer not null default 0 check (deployments_succeeded >= 0),
  deployments_failed integer not null default 0 check (deployments_failed >= 0),
  rollbacks integer not null default 0 check (rollbacks >= 0),
  redeploys integer not null default 0 check (redeploys >= 0),
  total_build_ms bigint not null default 0 check (total_build_ms >= 0),
  updated_at timestamptz not null default now(),
  primary key (project_id, usage_date, environment)
);

comment on table public.hosting_deployment_usage is
  'Per-project daily deployment counters. Counts and durations only: the provider reports no per-deployment cost.';

create index if not exists hosting_deployment_usage_owner_idx
  on public.hosting_deployment_usage (owner_id, usage_date desc);

alter table public.hosting_deployment_usage enable row level security;

drop policy if exists hosting_deployment_usage_select_owner
  on public.hosting_deployment_usage;
create policy hosting_deployment_usage_select_owner
  on public.hosting_deployment_usage
  for select
  to authenticated
  using (exists (
    select 1
      from public.projects p
     where p.project_id = hosting_deployment_usage.project_id
       and p.user_id = (select auth.uid())
  ));

revoke all on public.hosting_deployment_usage from public, anon, authenticated;
grant select on public.hosting_deployment_usage to authenticated;

-- ═══ Write RPCs ═════════════════════════════════════════════════════════════
--
-- ⚠️ EVERY WRITE IS SERVICE-ROLE ONLY. The authenticated role has SELECT on these
-- tables and no INSERT/UPDATE at all. A deployment record is evidence; an owner
-- who could write one could forge a successful deployment, a passing health check
-- or a verified domain.

-- Record what started an attempt. Called by the publish/rollback/redeploy path
-- immediately after `begin_hosting_attempt` returns.
create or replace function public.set_hosting_attempt_trigger(
  p_id uuid,
  p_trigger text,
  p_environment text default 'production',
  p_manifest jsonb default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_trigger not in ('publish', 'rollback', 'redeploy', 'restart') then
    raise exception 'invalid deployment trigger' using errcode = '22023';
  end if;
  if p_environment not in ('preview', 'staging', 'production') then
    raise exception 'invalid deployment environment' using errcode = '22023';
  end if;

  -- ⚠️ THE GUARD IS ON THE TRIGGER ALONE, NOT ON THE MANIFEST.
  --
  -- An earlier draft also required `manifest is null` here. That coupled two
  -- independent facts and created a real ordering hazard: if the manifest was
  -- recorded first, the trigger could then never be set, and a rollback would be
  -- permanently mislabelled as a publish. The manifest is merged with coalesce
  -- instead, so either write order works.
  --
  -- A row whose trigger is still the default 'publish' may be relabelled once.
  -- Once it holds 'rollback', 'redeploy' or 'restart' it can never be changed
  -- again, so a later stage cannot rewrite a rollback into a publish.
  update public.hosting_deployment_attempts a
     set deploy_trigger = p_trigger,
         environment = p_environment,
         manifest = coalesce(a.manifest, p_manifest),
         updated_at = now()
   where a.id = p_id
     and a.deploy_trigger = 'publish';

  if not found then
    -- Already set, or no such attempt. Neither is an error for an idempotent
    -- caller, but a missing attempt must not silently pass.
    if not exists (select 1 from public.hosting_deployment_attempts a where a.id = p_id) then
      raise exception 'hosting attempt not found' using errcode = 'P0002';
    end if;
  end if;
end;
$$;

revoke all on function public.set_hosting_attempt_trigger(uuid, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.set_hosting_attempt_trigger(uuid, text, text, jsonb)
  to service_role;

-- Append one event. Bounded and redacted by the caller; the constraints here are
-- the second line of defence.
create or replace function public.append_hosting_deployment_event(
  p_project_id text,
  p_attempt_id uuid,
  p_kind text,
  p_lifecycle text default null,
  p_summary text default null,
  p_detail jsonb default '{}'::jsonb
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_id bigint;
begin
  select p.user_id into v_owner
    from public.projects p
   where p.project_id = p_project_id;
  if v_owner is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;

  -- An attempt id must belong to the same project. Cross-project linkage would
  -- let one project's history reference another's deployment.
  if p_attempt_id is not null and not exists (
    select 1 from public.hosting_deployment_attempts a
     where a.id = p_attempt_id and a.project_id = p_project_id
  ) then
    raise exception 'attempt does not belong to this project' using errcode = '22023';
  end if;

  insert into public.hosting_deployment_events (
    project_id, attempt_id, owner_id, kind, lifecycle, summary, detail
  ) values (
    p_project_id, p_attempt_id, v_owner, p_kind, p_lifecycle,
    left(nullif(trim(p_summary), ''), 500),
    coalesce(p_detail, '{}'::jsonb)
  )
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.append_hosting_deployment_event(text, uuid, text, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.append_hosting_deployment_event(text, uuid, text, text, text, jsonb)
  to service_role;

-- Register or update one environment. The provider id is written here, after the
-- provider returned it, and never accepted from a browser.
create or replace function public.upsert_hosting_deployment_environment(
  p_project_id text,
  p_environment text,
  p_provider_environment_id text default null,
  p_provider_service_id text default null,
  p_url text default null,
  p_cloned_from text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_id uuid;
begin
  if p_environment not in ('preview', 'staging', 'production') then
    raise exception 'invalid deployment environment' using errcode = '22023';
  end if;

  select p.user_id into v_owner
    from public.projects p
   where p.project_id = p_project_id;
  if v_owner is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;

  insert into public.hosting_deployment_environments (
    project_id, owner_id, environment, provider_environment_id,
    provider_service_id, url, cloned_from_environment
  ) values (
    p_project_id, v_owner, p_environment,
    nullif(trim(p_provider_environment_id), ''),
    nullif(trim(p_provider_service_id), ''),
    nullif(trim(p_url), ''),
    nullif(trim(p_cloned_from), '')
  )
  on conflict (project_id, environment) do update
    set provider_environment_id = coalesce(
          excluded.provider_environment_id,
          public.hosting_deployment_environments.provider_environment_id
        ),
        provider_service_id = coalesce(
          excluded.provider_service_id,
          public.hosting_deployment_environments.provider_service_id
        ),
        url = coalesce(
          excluded.url,
          public.hosting_deployment_environments.url
        ),
        cloned_from_environment = coalesce(
          excluded.cloned_from_environment,
          public.hosting_deployment_environments.cloned_from_environment
        ),
        updated_at = now()
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.upsert_hosting_deployment_environment(text, text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.upsert_hosting_deployment_environment(text, text, text, text, text, text)
  to service_role;

-- Increment one day's usage counters.
--
-- ⚠️ INCREMENTS ARE ADDITIVE AND MUST BE NON-NEGATIVE. A counter is a total, so a
-- negative increment is refused outright rather than clamped: silently turning a
-- bad -5 into 0 would hide a caller bug behind a plausible number. Idempotency is
-- the caller's job — it must not replay the same event twice.
create or replace function public.record_hosting_deployment_usage(
  p_project_id text,
  p_environment text,
  p_started integer default 0,
  p_succeeded integer default 0,
  p_failed integer default 0,
  p_rollbacks integer default 0,
  p_redeploys integer default 0,
  p_build_ms bigint default 0
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
begin
  if p_environment not in ('preview', 'staging', 'production') then
    raise exception 'invalid deployment environment' using errcode = '22023';
  end if;
  if p_started < 0 or p_succeeded < 0 or p_failed < 0
     or p_rollbacks < 0 or p_redeploys < 0 or p_build_ms < 0 then
    raise exception 'usage increments must not be negative' using errcode = '22023';
  end if;

  select p.user_id into v_owner
    from public.projects p
   where p.project_id = p_project_id;
  if v_owner is null then
    raise exception 'project not found' using errcode = 'P0002';
  end if;

  insert into public.hosting_deployment_usage (
    project_id, owner_id, usage_date, environment,
    deployments_started, deployments_succeeded, deployments_failed,
    rollbacks, redeploys, total_build_ms
  ) values (
    p_project_id, v_owner, current_date, p_environment,
    p_started, p_succeeded, p_failed, p_rollbacks, p_redeploys, p_build_ms
  )
  on conflict (project_id, usage_date, environment) do update
    set deployments_started = public.hosting_deployment_usage.deployments_started + excluded.deployments_started,
        deployments_succeeded = public.hosting_deployment_usage.deployments_succeeded + excluded.deployments_succeeded,
        deployments_failed = public.hosting_deployment_usage.deployments_failed + excluded.deployments_failed,
        rollbacks = public.hosting_deployment_usage.rollbacks + excluded.rollbacks,
        redeploys = public.hosting_deployment_usage.redeploys + excluded.redeploys,
        total_build_ms = public.hosting_deployment_usage.total_build_ms + excluded.total_build_ms,
        updated_at = now();
end;
$$;

revoke all on function public.record_hosting_deployment_usage(text, text, integer, integer, integer, integer, integer, bigint)
  from public, anon, authenticated;
grant execute on function public.record_hosting_deployment_usage(text, text, integer, integer, integer, integer, integer, bigint)
  to service_role;

-- ═══ Schema marker ══════════════════════════════════════════════════════════
--
-- Advanced to 77 so the application can refuse the deployment surface on a
-- database that has 76 but not these tables. Every existing gate tests `>= 76`,
-- so advancing the marker cannot break the live publish path.

insert into public.hosting_schema_state (singleton, version)
values (true, 77)
on conflict (singleton) do update
   set version = greatest(public.hosting_schema_state.version, excluded.version),
       updated_at = now();
