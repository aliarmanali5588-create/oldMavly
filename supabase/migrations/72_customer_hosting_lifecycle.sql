-- Mavly — durable customer-hosting lifecycle, provider idempotency, per-domain
-- state, DNS ownership registry and cleanup outbox.
--
-- ⚠️ ADDITIVE AND NON-DESTRUCTIVE. Every new table is new; every new column is
-- nullable; no historical deployment, domain, routing or project row is rewritten
-- or deleted. `project_deployments` remains the authoritative CURRENT mapping for
-- a project. This migration adds the per-attempt history and the durable work
-- records the reconciler (Railway worker) and the cleanup worker need.
--
-- ⚠️ WHAT THIS MIGRATION DOES NOT DO. It performs no provider call, creates no
-- Railway resource, writes no DNS record, and does not attach a domain. It is
-- schema and database authority only.
--
-- Authority model:
--   * `hosting_deployment_attempts` — owner may SELECT their own project's rows.
--     Creation, advance, retry and terminal writes are RPCs: `begin` is
--     owner-checked, every other mutation is service_role only and fenced by a
--     worker lease.
--   * `hosting_provider_operations` — service_role only. It records the
--     deterministic operation key Mavly persisted BEFORE a non-idempotent
--     provider create, so a retry can reconcile by provider identity instead of
--     creating a second resource.
--   * `hosting_dns_records` — service_role only. Mavly-owned Cloudflare records,
--     recorded for audit and so cleanup never guesses by comment alone.
--   * `hosting_cleanup_jobs` — service_role only, with an owner-checked enqueue
--     RPC. The job row survives project deletion (project_id is detached) and
--     carries the provider ids it must delete.
--   * `project_custom_domains` gains per-hostname Railway/DNS/certificate state.
--     Ownership stays in the existing `status`/`verified_at` columns; readiness
--     is separate and can only become `live` after provider DNS + certificate
--     evidence and the Mavly ownership check.
--
-- Apply after 56, 59, 60, 62 and 71. Migration 71 owns the private Railway
-- claim proof; hosting reuse that proof so a worker identity is never accepted
-- merely because a caller supplied a string. Nothing here re-enables a retired
-- provider.

begin;

-- PostgreSQL does not allow IF outside a PL/pgSQL block. Keep every apply-time
-- capability check inside one DO block so a partial schema fails before any DDL.
do $$
begin
  if to_regprocedure('public.verify_generation_worker_claim(text,text)') is null then
    raise exception 'MIGRATION_71_REQUIRED' using errcode = '55000';
  end if;

  -- Migration 59 owns the domain/route tables this migration extends. Migrations
  -- 09 and 56 own deployment columns used by the fenced mapping write; without an
  -- apply-time check a partial migration would succeed and fail only when a worker
  -- later tries to publish.
  if to_regclass('public.projects') is null
     or to_regclass('public.project_deployments') is null
     or to_regclass('public.project_custom_domains') is null
     or to_regclass('public.customer_host_routes') is null
     or to_regclass('public.customer_host_route_settings') is null then
    raise exception 'MIGRATION_59_REQUIRED' using errcode = '55000';
  end if;

  if exists (
    with required(name) as (
      values ('railway_project_id'), ('railway_service_id'),
             ('railway_environment_id'), ('railway_deployment_id'),
             ('source_commit_sha'), ('dns_status'), ('certificate_status')
    )
    select 1 from required r
     where not exists (
       select 1 from information_schema.columns c
        where c.table_schema = 'public'
          and c.table_name = 'project_deployments'
          and c.column_name = r.name
     )
  ) then
    raise exception 'MIGRATION_56_REQUIRED' using errcode = '55000';
  end if;

  if exists (
    with required(name) as (
      values ('mavly_domain_status'), ('mavly_domain_checked_at')
    )
    select 1 from required r
     where not exists (
       select 1 from information_schema.columns c
        where c.table_schema = 'public'
          and c.table_name = 'project_deployments'
          and c.column_name = r.name
     )
  ) then
    raise exception 'MIGRATION_09_REQUIRED' using errcode = '55000';
  end if;
end
$$;

-- ═══ Attempt history ═════════════════════════════════════════════════════════
-- One row per (project, immutable source commit). A republish of the SAME commit
-- reuses the row, which is what makes a repeated Publish click idempotent while
-- still allowing a retry after a terminal failure.

create table if not exists public.hosting_deployment_attempts (
  id uuid primary key default gen_random_uuid(),
  project_id text not null references public.projects (project_id) on delete cascade,
  owner_id uuid not null,
  provider text not null default 'railway'
    check (provider in ('railway')),
  lifecycle text not null default 'queued'
    check (lifecycle in (
      'queued', 'provisioning', 'preparing_source', 'committing_source',
      'creating_service', 'building', 'deploying', 'configuring_domain',
      'verifying_dns', 'issuing_certificate', 'verifying_site', 'ready',
      'failed', 'cancelling', 'cancelled', 'deleting', 'deleted'
    )),
  hostname text,
  railway_project_id text,
  railway_service_id text,
  railway_environment_id text,
  railway_deployment_id text,
  previous_deployment_id text,
  custom_domain_id text,
  source_repository text,
  source_branch text,
  source_commit_sha text,
  dns_status text,
  certificate_status text,
  health_status text,
  error_code text,
  error_summary text,
  attempt integer not null default 1 check (attempt between 1 and 1000),
  retry_count integer not null default 0 check (retry_count between 0 and 1000),
  next_retry_at timestamptz not null default now(),
  lease_owner text,
  lease_expires_at timestamptz,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint hosting_deployment_attempts_hostname_shape check (
    hostname is null
    or (
      hostname = lower(hostname)
      and length(hostname) <= 253
      and hostname ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$'
    )
  ),
  constraint hosting_deployment_attempts_commit_shape check (
    source_commit_sha is null or source_commit_sha ~ '^[a-f0-9]{40}([a-f0-9]{24})?$'
  ),
  constraint hosting_deployment_attempts_terminal_shape check (
    (lifecycle in ('ready', 'failed', 'cancelled', 'deleted') and finished_at is not null)
    or (lifecycle not in ('ready', 'failed', 'cancelled', 'deleted') and finished_at is null)
  )
);

comment on table public.hosting_deployment_attempts is
  'Durable per-publish lifecycle history for Railway customer hosting. Owner may read their own rows; only fenced service-role RPCs may advance them.';

create unique index if not exists hosting_deployment_attempts_commit_idx
  on public.hosting_deployment_attempts (project_id, source_commit_sha)
  where source_commit_sha is not null;

create index if not exists hosting_deployment_attempts_inflight_idx
  on public.hosting_deployment_attempts (next_retry_at)
  where lifecycle not in ('ready', 'failed', 'cancelled', 'deleted');

create index if not exists hosting_deployment_attempts_project_idx
  on public.hosting_deployment_attempts (project_id, started_at desc);

create index if not exists hosting_deployment_attempts_lease_idx
  on public.hosting_deployment_attempts (lease_expires_at)
  where lifecycle not in ('ready', 'failed', 'cancelled', 'deleted');

alter table public.hosting_deployment_attempts enable row level security;

drop policy if exists hosting_deployment_attempts_select_owner
  on public.hosting_deployment_attempts;
create policy hosting_deployment_attempts_select_owner
  on public.hosting_deployment_attempts
  for select
  to authenticated
  using (exists (
    select 1
      from public.projects p
     where p.project_id = hosting_deployment_attempts.project_id
       and p.user_id = (select auth.uid())
  ));

revoke all on public.hosting_deployment_attempts from public, anon, authenticated;
grant select on public.hosting_deployment_attempts to authenticated;

-- ═══ Provider-operation ledger ═══════════════════════════════════════════════
-- The key is server-derived (for example `railway_project:<project_id>`), never
-- browser-supplied. A `pending` row written before a create lets a retry know the
-- provider may already hold the resource and reconcile by deterministic name.

create table if not exists public.hosting_provider_operations (
  operation_key text primary key
    check (operation_key ~ '^[a-z0-9_:-]{3,200}$'),
  project_id text references public.projects (project_id) on delete set null,
  kind text not null check (kind in (
    'railway_project', 'railway_environment', 'railway_service',
    'github_repository', 'github_commit', 'railway_domain',
    'railway_deployment', 'cloudflare_record', 'cleanup'
  )),
  status text not null
    check (status in ('pending', 'completed', 'failed')),
  provider_id text,
  attempt_id uuid references public.hosting_deployment_attempts (id) on delete set null,
  error_code text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists hosting_provider_operations_project_idx
  on public.hosting_provider_operations (project_id, kind);

alter table public.hosting_provider_operations enable row level security;
revoke all on public.hosting_provider_operations from public, anon, authenticated;

-- ═══ Per-hostname Railway/DNS/certificate state ══════════════════════════════
-- `status` keeps its existing ownership meaning (pending_verification|verified).
-- `readiness` is the provider + network truth and may only reach `live` after the
-- Railway custom domain reports every routing record VALID, its certificate
-- ISSUED and Mavly's own HTTPS probe succeeded.

alter table public.project_custom_domains
  add column if not exists railway_domain_id text,
  add column if not exists dns_target text,
  add column if not exists routing_records jsonb,
  add column if not exists dns_status text,
  add column if not exists certificate_status text,
  add column if not exists readiness text not null default 'pending'
    check (readiness in ('pending', 'verified', 'live', 'failed', 'removing')),
  add column if not exists failure_code text,
  add column if not exists failure_message text,
  add column if not exists last_checked_at timestamptz,
  add column if not exists updated_at timestamptz not null default now();

comment on column public.project_custom_domains.readiness is
  'Provider + network readiness. `live` requires verified ownership, every Railway DNS record VALID, certificate ISSUED and a successful HTTPS probe.';

create index if not exists project_custom_domains_readiness_idx
  on public.project_custom_domains (readiness);

-- ═══ Mavly-owned DNS record registry ═════════════════════════════════════════

create table if not exists public.hosting_dns_records (
  id uuid primary key default gen_random_uuid(),
  project_id text references public.projects (project_id) on delete set null,
  hostname text not null,
  zone text not null default 'mavly.xyz',
  record_name text not null,
  record_type text not null check (record_type in ('CNAME', 'TXT')),
  record_value text not null,
  provider_record_id text,
  removed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (record_name, record_type)
);

create index if not exists hosting_dns_records_project_idx
  on public.hosting_dns_records (project_id, removed_at);

alter table public.hosting_dns_records enable row level security;
revoke all on public.hosting_dns_records from public, anon, authenticated;

-- ═══ Durable cleanup outbox ═══════════════════════════════════════════════════
-- Cleanup outlives the project row: `project_id` becomes NULL on cascade, and the
-- provider identifiers the worker needs are snapshotted here.

create table if not exists public.hosting_cleanup_jobs (
  id uuid primary key default gen_random_uuid(),
  project_id text,
  owner_id uuid,
  kind text not null check (kind in ('unpublish', 'delete')),
  state text not null default 'pending'
    check (state in ('pending', 'running', 'done', 'failed')),
  hostname text not null,
  railway_project_id text,
  railway_service_id text,
  railway_environment_id text,
  railway_domain_ids text[] not null default '{}',
  attempts integer not null default 0 check (attempts between 0 and 100),
  next_attempt_at timestamptz not null default now(),
  lease_owner text,
  lease_expires_at timestamptz,
  last_error_code text,
  last_error_summary text,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists hosting_cleanup_jobs_pending_idx
  on public.hosting_cleanup_jobs (next_attempt_at)
  where state in ('pending', 'running');

create unique index if not exists hosting_cleanup_jobs_open_idx
  on public.hosting_cleanup_jobs (project_id, kind)
  where state in ('pending', 'running');

alter table public.hosting_cleanup_jobs enable row level security;
revoke all on public.hosting_cleanup_jobs from public, anon, authenticated;

-- ═══ Schema marker ═══════════════════════════════════════════════════════════

create table if not exists public.hosting_schema_state (
  singleton boolean primary key default true check (singleton),
  version integer not null,
  updated_at timestamptz not null default now()
);

insert into public.hosting_schema_state (singleton, version)
values (true, 72)
on conflict (singleton) do update
   set version = greatest(public.hosting_schema_state.version, excluded.version),
       updated_at = now();

create or replace function public.hosting_schema_version()
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select s.version from public.hosting_schema_state s where s.singleton), 0)
$$;

revoke all on function public.hosting_schema_version() from public;
grant execute on function public.hosting_schema_version() to anon, authenticated, service_role;

-- ═══ Attempt RPCs ════════════════════════════════════════════════════════════

create or replace function public.begin_hosting_attempt(
  p_project_id text,
  p_source_commit_sha text,
  p_hostname text,
  p_source_repository text,
  p_source_branch text
)
returns table(
  id uuid,
  lifecycle text,
  attempt integer,
  started_at timestamptz,
  reused boolean
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_commit text := lower(trim(p_source_commit_sha));
  v_hostname text := lower(trim(p_hostname));
  v_existing public.hosting_deployment_attempts%rowtype;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.projects p
     where p.project_id = p_project_id and p.user_id = v_uid
  ) then
    raise exception 'project not found' using errcode = '42501';
  end if;
  if v_commit is null or v_commit !~ '^[a-f0-9]{40}([a-f0-9]{24})?$' then
    raise exception 'invalid source commit' using errcode = '22023';
  end if;
  if v_hostname is null
     or length(v_hostname) > 253
     or v_hostname !~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$' then
    raise exception 'invalid hostname' using errcode = '22023';
  end if;

  -- Serialize this owner's admission decision. The count, same-project check and
  -- insert must be one operation: two concurrent publishes must not both observe
  -- an empty slot or start competing provider work for the same project.
  perform pg_advisory_xact_lock(hashtext(v_uid::text));

  -- One in-flight deployment per project. Exact-commit reuse below is idempotent;
  -- a different commit must wait instead of racing the publish that owns the
  -- project's single deployment slot.
  if exists (
    select 1
      from public.hosting_deployment_attempts a
     where a.project_id = p_project_id
       and a.source_commit_sha is distinct from v_commit
       and a.lifecycle not in ('ready', 'failed', 'cancelled', 'deleted')
  ) then
    raise exception 'a deployment for this project is already in progress'
      using errcode = '53400';
  end if;

  -- Bounded concurrency per owner: two OTHER projects may be deploying at once.
  -- This is an operational safeguard (bounded provider work), not a price, and
  -- it never counts the project being published. Terminal rows do not count.
  if (
    select count(*)
      from public.hosting_deployment_attempts a
      join public.projects p on p.project_id = a.project_id
     where p.user_id = v_uid
       and a.lifecycle not in ('ready', 'failed', 'cancelled', 'deleted')
       and a.project_id <> p_project_id
  ) >= 2 then
    raise exception 'too many concurrent hosting deployments' using errcode = '53400';
  end if;

  select * into v_existing
    from public.hosting_deployment_attempts a
   where a.project_id = p_project_id
     and a.source_commit_sha = v_commit;

  if found then
    id := v_existing.id;
    lifecycle := v_existing.lifecycle;
    attempt := v_existing.attempt;
    started_at := v_existing.started_at;
    reused := true;
    return next;
    return;
  end if;

  insert into public.hosting_deployment_attempts (
    project_id, owner_id, lifecycle, hostname, source_repository,
    source_branch, source_commit_sha, next_retry_at
  ) values (
    p_project_id, v_uid, 'queued', v_hostname,
    nullif(trim(p_source_repository), ''), nullif(trim(p_source_branch), ''),
    v_commit, now() + interval '120 seconds'
  )
  on conflict (project_id, source_commit_sha)
    where source_commit_sha is not null
    do nothing
  returning * into v_existing;

  -- A concurrent, already-committed caller won the unique commit key. Report the
  -- existing row instead of raising a unique violation, and never reset its lease.
  if not found then
    select * into v_existing
      from public.hosting_deployment_attempts a
     where a.project_id = p_project_id
       and a.source_commit_sha = v_commit;
    if not found then
      raise exception 'hosting attempt could not be started' using errcode = 'P0001';
    end if;
    reused := true;
  else
    reused := false;
  end if;

  id := v_existing.id;
  lifecycle := v_existing.lifecycle;
  attempt := v_existing.attempt;
  started_at := v_existing.started_at;
  return next;
end;
$$;

revoke all on function public.begin_hosting_attempt(text, text, text, text, text)
  from public, anon;
grant execute on function public.begin_hosting_attempt(text, text, text, text, text)
  to authenticated, service_role;

-- Owner checkpoint for the provider identifiers a publish obtains. Only an
-- in-flight, owner-owned attempt can be checkpointed, and the owner may not set
-- a terminal or verification lifecycle: readiness stays worker-owned.
create or replace function public.record_hosting_attempt_resources(
  p_id uuid,
  p_lifecycle text,
  p_fields jsonb default '{}'::jsonb
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_lifecycle text := trim(p_lifecycle);
  v_updated integer;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;
  if v_lifecycle is null or v_lifecycle not in (
    'queued', 'provisioning', 'preparing_source', 'committing_source',
    'creating_service', 'building', 'deploying', 'configuring_domain'
  ) then
    raise exception 'invalid owner lifecycle' using errcode = '22023';
  end if;
  -- Bounded, server-derived provider metadata. No credential, URL or log text
  -- belongs in these fields, and a malformed id must not poison a worker claim.
  if coalesce(p_fields->>'railway_project_id', '') !~ '^[A-Za-z0-9_-]{0,200}$'
     or coalesce(p_fields->>'railway_service_id', '') !~ '^[A-Za-z0-9_-]{0,200}$'
     or coalesce(p_fields->>'railway_environment_id', '') !~ '^[A-Za-z0-9_-]{0,200}$'
     or coalesce(p_fields->>'railway_deployment_id', '') !~ '^[A-Za-z0-9_-]{0,200}$'
     or coalesce(p_fields->>'custom_domain_id', '') !~ '^[A-Za-z0-9_-]{0,200}$'
     or coalesce(p_fields->>'previous_deployment_id', '') !~ '^[A-Za-z0-9_-]{0,200}$'
     or coalesce(p_fields->>'source_repository', '') !~ '^[A-Za-z0-9._/-]{0,200}$'
     or coalesce(p_fields->>'source_branch', '') !~ '^[A-Za-z0-9._/-]{0,200}$' then
    raise exception 'invalid provider metadata' using errcode = '22023';
  end if;

  update public.hosting_deployment_attempts a
     set lifecycle = v_lifecycle,
         railway_project_id = coalesce(nullif(p_fields->>'railway_project_id', ''), a.railway_project_id),
         railway_service_id = coalesce(nullif(p_fields->>'railway_service_id', ''), a.railway_service_id),
         railway_environment_id = coalesce(nullif(p_fields->>'railway_environment_id', ''), a.railway_environment_id),
         railway_deployment_id = coalesce(nullif(p_fields->>'railway_deployment_id', ''), a.railway_deployment_id),
         custom_domain_id = coalesce(nullif(p_fields->>'custom_domain_id', ''), a.custom_domain_id),
         previous_deployment_id = coalesce(nullif(p_fields->>'previous_deployment_id', ''), a.previous_deployment_id),
         source_repository = coalesce(nullif(p_fields->>'source_repository', ''), a.source_repository),
         source_branch = coalesce(nullif(p_fields->>'source_branch', ''), a.source_branch),
         -- Never shorten an existing delay, and never let repeated checkpoints
         -- postpone reconciliation beyond a short bounded window.
         next_retry_at = least(
           greatest(a.next_retry_at, now() + interval '120 seconds'),
           now() + interval '300 seconds'
         ),
         updated_at = now()
   where a.id = p_id
     and a.lifecycle not in ('ready', 'failed', 'cancelled', 'deleted')
     and public.hosting_lifecycle_can_transition(a.lifecycle, v_lifecycle)
     and (a.lease_owner is null or a.lease_expires_at <= now())
     and exists (
       select 1 from public.projects p
        where p.project_id = a.project_id and p.user_id = v_uid
     );

  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

revoke all on function public.record_hosting_attempt_resources(uuid, text, jsonb)
  from public, anon;
grant execute on function public.record_hosting_attempt_resources(uuid, text, jsonb)
  to authenticated, service_role;

create or replace function public.list_hosting_attempts(
  p_project_id text,
  p_limit integer default 20
)
returns table(
  id uuid,
  lifecycle text,
  attempt integer,
  hostname text,
  railway_deployment_id text,
  source_commit_sha text,
  dns_status text,
  certificate_status text,
  health_status text,
  error_code text,
  error_summary text,
  started_at timestamptz,
  finished_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null or not exists (
    select 1 from public.projects p
     where p.project_id = p_project_id and p.user_id = v_uid
  ) then
    raise exception 'project not found' using errcode = '42501';
  end if;

  return query
    select a.id, a.lifecycle, a.attempt, a.hostname, a.railway_deployment_id,
           a.source_commit_sha, a.dns_status, a.certificate_status,
           a.health_status, a.error_code, a.error_summary, a.started_at,
           a.finished_at
      from public.hosting_deployment_attempts a
     where a.project_id = p_project_id
     order by a.started_at desc
     limit greatest(1, least(coalesce(p_limit, 20), 50));
end;
$$;

revoke all on function public.list_hosting_attempts(text, integer)
  from public, anon;
grant execute on function public.list_hosting_attempts(text, integer)
  to authenticated, service_role;

create or replace function public.reopen_hosting_attempt(
  p_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_row public.hosting_deployment_attempts%rowtype;
  v_updated integer;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  select * into v_row
    from public.hosting_deployment_attempts a
   where a.id = p_id;

  if not found then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;
  if not exists (
    select 1 from public.projects p
     where p.project_id = v_row.project_id and p.user_id = v_uid
  ) then
    raise exception 'project not found' using errcode = '42501';
  end if;

  /**
   * Only a terminal attempt can be retried. The terminal check is repeated in
   * the UPDATE so two concurrent clicks cannot both reopen the same row.
   */
  update public.hosting_deployment_attempts a
     set lifecycle = 'queued',
         attempt = a.attempt + 1,
         retry_count = 0,
         error_code = null,
         error_summary = null,
         finished_at = null,
         next_retry_at = now(),
         lease_owner = null,
         lease_expires_at = null,
         started_at = now(),
         updated_at = now()
   where a.id = p_id
     and a.lifecycle in ('failed', 'cancelled')
     and a.attempt < 1000;

  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

revoke all on function public.reopen_hosting_attempt(uuid) from public, anon;
grant execute on function public.reopen_hosting_attempt(uuid)
  to authenticated, service_role;

-- Owner-reported failure. Only a failure can be recorded this way: readiness and
-- success remain worker-owned, so a client cannot mark its own publish live.
create or replace function public.fail_hosting_attempt(
  p_id uuid,
  p_error_code text,
  p_error_summary text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_updated integer;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  update public.hosting_deployment_attempts a
     set lifecycle = 'failed',
         error_code = left(coalesce(nullif(trim(p_error_code), ''), 'HOSTING_FAILED'), 120),
         error_summary = left(coalesce(nullif(trim(p_error_summary), ''), 'The publish did not complete.'), 500),
         finished_at = coalesce(a.finished_at, now()),
         lease_owner = null,
         lease_expires_at = null,
         updated_at = now()
   where a.id = p_id
     and a.lifecycle not in ('ready', 'failed', 'cancelled', 'deleted')
     and exists (
       select 1 from public.projects p
        where p.project_id = a.project_id and p.user_id = v_uid
     );

  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

revoke all on function public.fail_hosting_attempt(uuid, text, text)
  from public, anon;
grant execute on function public.fail_hosting_attempt(uuid, text, text)
  to authenticated, service_role;

-- ═══ Service-role reconciliation RPCs ════════════════════════════════════════

-- The SQL mirror of `canTransition()` in
-- `src/lib/hosting/customer-hosting/lifecycle.ts`. The database enforces the
-- same move table as the worker: a status read never turns `queued` into
-- `ready`, and a terminal attempt cannot be resurrected.
create or replace function public.hosting_lifecycle_can_transition(
  p_from text,
  p_to text
)
returns boolean
language sql
immutable
parallel safe
set search_path = ''
as $$
  select coalesce(
    p_from = p_to
    or case p_from
      when 'queued' then p_to in (
        'provisioning', 'preparing_source', 'committing_source',
        'creating_service', 'building', 'deploying', 'failed', 'cancelling'
      )
      when 'provisioning' then p_to in (
        'preparing_source', 'committing_source', 'creating_service', 'building',
        'deploying', 'configuring_domain', 'failed', 'cancelling'
      )
      when 'preparing_source' then p_to in (
        'committing_source', 'creating_service', 'failed', 'cancelling'
      )
      when 'committing_source' then p_to in (
        'provisioning', 'creating_service', 'building', 'deploying',
        'failed', 'cancelling'
      )
      when 'creating_service' then p_to in (
        'building', 'deploying', 'configuring_domain', 'failed', 'cancelling'
      )
      when 'building' then p_to in (
        'deploying', 'configuring_domain', 'verifying_dns',
        'issuing_certificate', 'verifying_site', 'failed', 'cancelling'
      )
      when 'deploying' then p_to in (
        'configuring_domain', 'verifying_dns', 'issuing_certificate',
        'verifying_site', 'ready', 'failed', 'cancelling'
      )
      when 'configuring_domain' then p_to in (
        'verifying_dns', 'issuing_certificate', 'verifying_site',
        'ready', 'failed', 'cancelling'
      )
      when 'verifying_dns' then p_to in (
        'issuing_certificate', 'verifying_site', 'ready', 'failed', 'cancelling'
      )
      when 'issuing_certificate' then p_to in (
        'verifying_site', 'ready', 'failed', 'cancelling'
      )
      when 'verifying_site' then p_to in ('ready', 'failed', 'cancelling')
      when 'ready' then p_to in ('queued', 'deleting')
      when 'failed' then p_to in ('queued', 'deleting')
      when 'cancelling' then p_to in ('cancelled', 'failed')
      when 'cancelled' then p_to in ('queued', 'deleting')
      when 'deleting' then p_to in ('deleted', 'failed')
      else false
    end,
    false
  );
$$;
revoke all on function public.hosting_lifecycle_can_transition(text, text)
  from public, anon, authenticated, service_role;

-- Replace any uncommitted three-argument prototype so no unverified overload
-- remains callable by service_role.
drop function if exists public.claim_hosting_attempts(text, integer, integer);
create or replace function public.claim_hosting_attempts(
  p_claim_secret text,
  p_worker_id text,
  p_limit integer default 2,
  p_lease_seconds integer default 120
)
returns table(
  id uuid,
  project_id text,
  owner_id uuid,
  lifecycle text,
  hostname text,
  railway_project_id text,
  railway_service_id text,
  railway_environment_id text,
  railway_deployment_id text,
  custom_domain_id text,
  source_commit_sha text,
  attempt integer,
  retry_count integer,
  started_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_worker text := trim(p_worker_id);
  v_limit integer := greatest(1, least(coalesce(p_limit, 2), 10));
  v_lease integer := greatest(30, least(coalesce(p_lease_seconds, 120), 600));
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  if v_worker is null or length(v_worker) = 0 or length(v_worker) > 100 then
    raise exception 'invalid worker id' using errcode = '22023';
  end if;
  -- The worker id is an identity assertion, never a caller-selected label.
  -- 'railway-generation-worker' is the only process this service may host.
  if v_worker is distinct from 'railway-generation-worker' then
    raise exception 'INVALID_WORKER' using errcode = '42501';
  end if;
  perform public.verify_generation_worker_claim(p_claim_secret, v_worker);

  return query
    with claimed as (
      select a.id
        from public.hosting_deployment_attempts a
       where a.lifecycle not in ('ready', 'failed', 'cancelled', 'deleted')
         and a.next_retry_at <= now()
         and a.retry_count < 1000
         and (a.lease_expires_at is null or a.lease_expires_at < now())
       order by a.next_retry_at asc
       limit v_limit
       for update skip locked
    )
    update public.hosting_deployment_attempts a
       set lease_owner = v_worker,
           lease_expires_at = now() + make_interval(secs => v_lease),
           updated_at = now()
      from claimed c
     where a.id = c.id
    returning a.id, a.project_id, a.owner_id, a.lifecycle, a.hostname,
              a.railway_project_id, a.railway_service_id,
              a.railway_environment_id, a.railway_deployment_id,
              a.custom_domain_id, a.source_commit_sha, a.attempt, a.retry_count,
              a.started_at;
end;
$$;

revoke all on function public.claim_hosting_attempts(text, text, integer, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.claim_hosting_attempts(text, text, integer, integer)
  to service_role;

create or replace function public.advance_hosting_attempt(
  p_id uuid,
  p_worker_id text,
  p_lifecycle text,
  p_fields jsonb default '{}'::jsonb
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_worker text := trim(p_worker_id);
  v_lifecycle text := trim(p_lifecycle);
  v_from_lifecycle text;
  v_terminal boolean;
  v_updated integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  if v_worker is distinct from 'railway-generation-worker' then
    raise exception 'INVALID_WORKER' using errcode = '42501';
  end if;
  if v_lifecycle is null or v_lifecycle not in (
    'queued', 'provisioning', 'preparing_source', 'committing_source',
    'creating_service', 'building', 'deploying', 'configuring_domain',
    'verifying_dns', 'issuing_certificate', 'verifying_site', 'ready',
    'failed', 'cancelling', 'cancelled', 'deleting', 'deleted'
  ) then
    raise exception 'invalid lifecycle' using errcode = '22023';
  end if;
  v_terminal := v_lifecycle in ('ready', 'failed', 'cancelled', 'deleted');

  -- Lock the row and prove the source state before writing. The same lifetime
  -- and worker fence is checked again by the UPDATE below.
  select a.lifecycle
    into v_from_lifecycle
    from public.hosting_deployment_attempts a
   where a.id = p_id
     and a.lease_owner = v_worker
     and a.lease_expires_at > now()
     and a.lifecycle not in ('ready', 'failed', 'cancelled', 'deleted')
   for update;
  if not found or not public.hosting_lifecycle_can_transition(v_from_lifecycle, v_lifecycle) then
    return false;
  end if;

  update public.hosting_deployment_attempts a
     set lifecycle = v_lifecycle,
         railway_project_id = coalesce(nullif(p_fields->>'railway_project_id', ''), a.railway_project_id),
         railway_service_id = coalesce(nullif(p_fields->>'railway_service_id', ''), a.railway_service_id),
         railway_environment_id = coalesce(nullif(p_fields->>'railway_environment_id', ''), a.railway_environment_id),
         railway_deployment_id = coalesce(nullif(p_fields->>'railway_deployment_id', ''), a.railway_deployment_id),
         previous_deployment_id = coalesce(nullif(p_fields->>'previous_deployment_id', ''), a.previous_deployment_id),
         custom_domain_id = coalesce(nullif(p_fields->>'custom_domain_id', ''), a.custom_domain_id),
         dns_status = coalesce(p_fields->>'dns_status', a.dns_status),
         certificate_status = coalesce(p_fields->>'certificate_status', a.certificate_status),
         health_status = coalesce(p_fields->>'health_status', a.health_status),
         error_code = case
           when p_fields ? 'error_code'
             then left(nullif(trim(p_fields->>'error_code'), ''), 120)
           else a.error_code
         end,
         error_summary = case
           when p_fields ? 'error_summary'
             then left(nullif(trim(p_fields->>'error_summary'), ''), 500)
           else a.error_summary
         end,
         retry_count = case
           when p_fields ? 'retry_count'
             then greatest(0, least(coalesce((p_fields->>'retry_count')::integer, 0), 1000))
           else a.retry_count
         end,
         next_retry_at = coalesce((p_fields->>'next_retry_at')::timestamptz, a.next_retry_at),
         finished_at = case when v_terminal then coalesce(a.finished_at, now()) else null end,
         lease_owner = case when v_terminal then null else a.lease_owner end,
         lease_expires_at = case when v_terminal then null else a.lease_expires_at end,
         updated_at = now()
   where a.id = p_id
     and a.lease_owner = v_worker
     and a.lease_expires_at > now();

  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

revoke all on function public.advance_hosting_attempt(uuid, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.advance_hosting_attempt(uuid, text, text, jsonb)
  to service_role;

create or replace function public.release_hosting_attempt(
  p_id uuid,
  p_worker_id text,
  p_delay_seconds integer,
  p_error_code text,
  p_error_summary text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_worker text := trim(p_worker_id);
  v_delay integer := greatest(0, least(coalesce(p_delay_seconds, 30), 900));
  v_updated integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  if v_worker is distinct from 'railway-generation-worker' then
    raise exception 'INVALID_WORKER' using errcode = '42501';
  end if;

  update public.hosting_deployment_attempts a
     set retry_count = a.retry_count + 1,
         next_retry_at = now() + make_interval(secs => v_delay),
         lease_owner = null,
         lease_expires_at = null,
         error_code = left(p_error_code, 80),
         error_summary = left(p_error_summary, 500),
         updated_at = now()
   where a.id = p_id
     and a.lease_owner = v_worker
     and a.lease_expires_at > now()
     and a.retry_count < 1000
     and a.lifecycle not in ('ready', 'failed', 'cancelled', 'deleted');

  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

revoke all on function public.release_hosting_attempt(uuid, text, integer, text, text)
  from public, anon, authenticated;
grant execute on function public.release_hosting_attempt(uuid, text, integer, text, text)
  to service_role;

-- Apply a reconciled attempt to the project's CURRENT deployment mapping.
--
-- ⚠️ ONE FENCED WRITE. The attempt row and `project_deployments` are updated in
-- the same statement context only when this worker still holds the lease and the
-- lifecycle move is legal. The previous `url` is never cleared by a failed
-- attempt, so the last good deployment remains recorded for rollback/recovery;
-- `wire` still withholds it until the row is `ready`.
create or replace function public.apply_hosting_attempt_result(
  p_attempt_id uuid,
  p_worker_id text,
  p_lifecycle text,
  p_fields jsonb default '{}'::jsonb
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_worker text := trim(p_worker_id);
  v_lifecycle text := trim(p_lifecycle);
  v_row public.hosting_deployment_attempts%rowtype;
  v_current_id uuid;
  v_advanced boolean;
  v_target_status text;
  v_domain_status text;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  if v_worker is distinct from 'railway-generation-worker' then
    raise exception 'INVALID_WORKER' using errcode = '42501';
  end if;

  -- The database enforces the same `ready` evidence rule as the reconciler:
  -- Railway DNS VALID, certificate ISSUED and a successful Mavly HTTPS probe.
  -- A fenced write alone never proves the site is live.
  if v_lifecycle = 'ready' and (
       lower(coalesce(p_fields->>'dns_status', '')) <> 'valid'
    or upper(coalesce(p_fields->>'certificate_status', '')) <> 'ISSUED'
    or lower(coalesce(p_fields->>'health_status', '')) <> 'ok'
  ) then
    raise exception 'READY_REQUIRES_PROVIDER_EVIDENCE' using errcode = '23514';
  end if;

  -- A superseded attempt must not overwrite the mapping for a newer commit.
  select a.id
    into v_current_id
    from public.hosting_deployment_attempts a
   where a.project_id = (
           select s.project_id
             from public.hosting_deployment_attempts s
            where s.id = p_attempt_id
         )
   order by a.started_at desc, a.created_at desc, a.id desc
   limit 1;
  if v_current_id is distinct from p_attempt_id then
    return false;
  end if;

  v_advanced := public.advance_hosting_attempt(p_attempt_id, v_worker, v_lifecycle, p_fields);
  if not v_advanced then
    return false;
  end if;

  -- Read AFTER the fenced advance, so the deployment row gets the error code and
  -- summary this call just wrote — never the previous attempt's values.
  select * into v_row
    from public.hosting_deployment_attempts a
   where a.id = p_attempt_id;
  if not found then
    return false;
  end if;

  v_target_status := case
    when v_lifecycle = 'ready' then 'ready'
    when v_lifecycle in ('failed', 'cancelled') then 'error'
    when v_lifecycle = 'cancelling' then 'building'
    when v_lifecycle = 'deleting' then 'unpublishing'
    when v_lifecycle = 'deleted' then 'unpublished'
    else 'building'
  end;
  v_domain_status := case
    when v_lifecycle = 'ready' then 'verified'
    when v_lifecycle in ('failed', 'cancelled') then 'error'
    else 'pending'
  end;

  update public.project_deployments d
     set status = v_target_status,
         url = case
                 when v_lifecycle = 'ready' then 'https://' || v_row.hostname
                 when v_lifecycle = 'deleted' then null
                 else d.url
               end,
         railway_project_id = coalesce(v_row.railway_project_id, d.railway_project_id),
         railway_service_id = coalesce(v_row.railway_service_id, d.railway_service_id),
         railway_environment_id = coalesce(v_row.railway_environment_id, d.railway_environment_id),
         railway_deployment_id = coalesce(v_row.railway_deployment_id, d.railway_deployment_id),
         source_commit_sha = coalesce(v_row.source_commit_sha, d.source_commit_sha),
         dns_status = coalesce(v_row.dns_status, d.dns_status),
         certificate_status = coalesce(v_row.certificate_status, d.certificate_status),
         mavly_domain_status = v_domain_status,
         last_unpublished_at = case
           when v_lifecycle = 'deleted' then now()
           else d.last_unpublished_at
         end,
         mavly_domain_checked_at = now(),
         error_code = case when v_lifecycle in ('failed', 'cancelled')
                           then left(coalesce(v_row.error_code, 'HOSTING_FAILED'), 120)
                           when v_lifecycle = 'ready' then null else d.error_code end,
         error_message = case when v_lifecycle in ('failed', 'cancelled')
                              then left(coalesce(v_row.error_summary, 'The hosting provider did not finish this deployment.'), 500)
                              when v_lifecycle = 'ready' then null else d.error_message end,
         last_published_at = case when v_lifecycle = 'ready' and d.last_published_at is null
                                  then now() else d.last_published_at end,
         updated_at = now()
   where d.project_id = v_row.project_id
     and d.provider = 'railway';

  -- A fenced attempt is not a reported success unless the current mapping row
  -- actually accepted the write.
  if not found then
    return false;
  end if;

  return true;
end;
$$
;

revoke all on function public.apply_hosting_attempt_result(uuid, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.apply_hosting_attempt_result(uuid, text, text, jsonb)
  to service_role;

-- ═══ Provider-operation RPC (service role only) ══════════════════════════════

create or replace function public.record_hosting_provider_operation(
  p_operation_key text,
  p_project_id text,
  p_kind text,
  p_status text,
  p_provider_id text,
  p_error_code text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  if p_operation_key is null or p_operation_key !~ '^[a-z0-9_:-]{3,200}$' then
    raise exception 'invalid operation key' using errcode = '22023';
  end if;
  if p_kind is null or p_kind not in (
    'railway_project', 'railway_environment', 'railway_service',
    'github_repository', 'github_commit', 'railway_domain',
    'railway_deployment', 'cloudflare_record', 'cleanup'
  ) then
    raise exception 'invalid provider operation kind' using errcode = '22023';
  end if;
  if p_status is null or p_status not in ('pending', 'completed', 'failed') then
    raise exception 'invalid provider operation status' using errcode = '22023';
  end if;
  if p_project_id is not null
     and not exists (select 1 from public.projects p where p.project_id = p_project_id) then
    raise exception 'unknown project' using errcode = '22023';
  end if;
  if length(coalesce(p_provider_id, '')) > 200 or length(coalesce(p_error_code, '')) > 120 then
    raise exception 'provider metadata is too long' using errcode = '22023';
  end if;

  insert into public.hosting_provider_operations (
    operation_key, project_id, kind, status, provider_id, error_code, updated_at
  ) values (
    p_operation_key, p_project_id, p_kind, p_status,
    nullif(trim(p_provider_id), ''), nullif(trim(p_error_code), ''), now()
  )
  on conflict (operation_key) do update
    set status = excluded.status,
        provider_id = coalesce(excluded.provider_id, public.hosting_provider_operations.provider_id),
        error_code = excluded.error_code,
        updated_at = now();

  return true;
end;
$$;

revoke all on function public.record_hosting_provider_operation(text, text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.record_hosting_provider_operation(text, text, text, text, text, text)
  to service_role;

-- ═══ DNS registry RPC (service role only) ════════════════════════════════════

create or replace function public.record_hosting_dns_record(
  p_project_id text,
  p_hostname text,
  p_record_name text,
  p_record_type text,
  p_record_value text,
  p_provider_record_id text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  if p_project_id is null
     or not exists (select 1 from public.projects p where p.project_id = p_project_id) then
    raise exception 'unknown project' using errcode = '22023';
  end if;
  if p_hostname is null
     or lower(trim(p_hostname)) !~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$'
     or length(lower(trim(p_hostname))) > 253 then
    raise exception 'invalid hostname' using errcode = '22023';
  end if;
  if p_record_type is null
     or p_record_name is null
     or p_record_value is null
     or upper(trim(p_record_type)) not in ('CNAME', 'TXT')
     or length(trim(p_record_name)) = 0
     or length(trim(p_record_name)) > 253
     or length(trim(p_record_value)) = 0
     or length(trim(p_record_value)) > 1000 then
    raise exception 'invalid DNS record' using errcode = '22023';
  end if;
  if lower(trim(p_record_name)) is distinct from lower(trim(p_hostname))
     and lower(trim(p_record_name)) not like ('%.' || lower(trim(p_hostname))) then
    raise exception 'DNS record name is outside the hostname' using errcode = '22023';
  end if;

  insert into public.hosting_dns_records (
    project_id, hostname, record_name, record_type, record_value,
    provider_record_id, removed_at, updated_at
  ) values (
    p_project_id, lower(trim(p_hostname)), lower(trim(p_record_name)),
    upper(trim(p_record_type)), trim(p_record_value),
    nullif(trim(p_provider_record_id), ''), null, now()
  )
  on conflict (record_name, record_type) do update
    set project_id = excluded.project_id,
        hostname = excluded.hostname,
        record_value = excluded.record_value,
        provider_record_id = coalesce(excluded.provider_record_id, public.hosting_dns_records.provider_record_id),
        removed_at = null,
        updated_at = now();

  return true;
end;
$$;

revoke all on function public.record_hosting_dns_record(text, text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.record_hosting_dns_record(text, text, text, text, text, text)
  to service_role;

create or replace function public.mark_hosting_dns_record_removed(
  p_hostname text,
  p_record_type text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;

  update public.hosting_dns_records r
     set removed_at = now(), updated_at = now()
   where r.hostname = lower(trim(p_hostname))
     and r.record_type = upper(trim(p_record_type))
     and r.removed_at is null;
  return found;
end;
$$;

revoke all on function public.mark_hosting_dns_record_removed(text, text)
  from public, anon, authenticated;
grant execute on function public.mark_hosting_dns_record_removed(text, text)
  to service_role;

-- ═══ Custom-domain state RPCs ════════════════════════════════════════════════

-- Migration 59's hostname-only primitive accepted the shared routing hash with
-- no project/owner scope. Revoke the client role so every verification goes
-- through the owner-scoped RPC below; historical rows are untouched.
revoke all on function public.mark_customer_custom_domain_verified(text, text)
  from public, anon, authenticated;
grant execute on function public.mark_customer_custom_domain_verified(text, text)
  to service_role;

-- Owner-scoped verification. The server-only RPC secret is still required (the
-- route performs the DNS proof); the owner check makes the database primitive
-- refuse a hostname belonging to another project.
create or replace function public.verify_customer_custom_domain_ownership(
  p_project_id text,
  p_hostname text,
  p_secret_hash text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_hostname text := lower(trim(p_hostname));
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    if v_uid is null or not exists (
      select 1 from public.projects p
       where p.project_id = p_project_id and p.user_id = v_uid
    ) then
      raise exception 'project not found' using errcode = '42501';
    end if;
  end if;

  if p_secret_hash is null or not exists (
    select 1 from public.customer_host_route_settings s
     where s.singleton and s.secret_hash = p_secret_hash
  ) then
    raise exception 'not authorized' using errcode = '42501';
  end if;

  update public.project_custom_domains d
     set status = 'verified',
         verified_at = coalesce(d.verified_at, now()),
         updated_at = now()
   where d.project_id = p_project_id
     and d.hostname = v_hostname;
  return found;
end;
$$;

revoke all on function public.verify_customer_custom_domain_ownership(text, text, text)
  from public, anon;
grant execute on function public.verify_customer_custom_domain_ownership(text, text, text)
  to authenticated, service_role;

-- Replace any uncommitted ten-argument prototype: only the server-only proof
-- carrying overload may write provider readiness.
drop function if exists public.set_customer_domain_provider_state(text, text, text, text, jsonb, text, text, text, text, text);
create or replace function public.set_customer_domain_provider_state(
  p_project_id text,
  p_hostname text,
  p_railway_domain_id text,
  p_dns_target text,
  p_routing_records jsonb,
  p_dns_status text,
  p_certificate_status text,
  p_readiness text,
  p_failure_code text,
  p_failure_message text,
  p_secret_hash text,
  p_health_ok boolean default false
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_hostname text := lower(trim(p_hostname));
  v_updated integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    if v_uid is null or not exists (
      select 1 from public.projects p
       where p.project_id = p_project_id and p.user_id = v_uid
    ) then
      raise exception 'project not found' using errcode = '42501';
    end if;
    -- The owner call is made by a server route that holds the routing proof;
    -- a browser cannot supply this hash. Without it, provider state cannot be
    -- written at all.
    if p_secret_hash is null or not exists (
      select 1 from public.customer_host_route_settings s
       where s.singleton and s.secret_hash = p_secret_hash
    ) then
      raise exception 'not authorized' using errcode = '42501';
    end if;
  end if;
  if p_readiness is null or p_readiness not in ('pending', 'verified', 'live', 'failed', 'removing') then
    raise exception 'invalid readiness' using errcode = '22023';
  end if;
  if p_readiness = 'live' and (
       coalesce(p_dns_status, '') <> 'valid'
    or upper(coalesce(p_certificate_status, '')) <> 'ISSUED'
    or coalesce(p_health_ok, false) is distinct from true
  ) then
    raise exception 'live requires valid DNS, an issued certificate and a successful probe'
      using errcode = '23514';
  end if;

  update public.project_custom_domains d
     set railway_domain_id = coalesce(nullif(trim(p_railway_domain_id), ''), d.railway_domain_id),
         dns_target = coalesce(nullif(trim(p_dns_target), ''), d.dns_target),
         routing_records = coalesce(p_routing_records, d.routing_records),
         dns_status = coalesce(p_dns_status, d.dns_status),
         certificate_status = coalesce(p_certificate_status, d.certificate_status),
         readiness = p_readiness,
         failure_code = nullif(trim(p_failure_code), ''),
         failure_message = left(nullif(trim(p_failure_message), ''), 300),
         last_checked_at = now(),
         updated_at = now()
   where d.project_id = p_project_id
     and d.hostname = v_hostname
     -- A domain can only be `live` after ownership was proven.
     and (p_readiness <> 'live' or d.status = 'verified');

  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

revoke all on function public.set_customer_domain_provider_state(text, text, text, text, jsonb, text, text, text, text, text, text, boolean)
  from public, anon;
grant execute on function public.set_customer_domain_provider_state(text, text, text, text, jsonb, text, text, text, text, text, text, boolean)
  to authenticated, service_role;

-- Owner-scoped read of the full per-domain state (metadata only; no credential).
create or replace function public.list_customer_custom_domains(p_project_id text)
returns table(
  hostname text,
  status text,
  verification_token text,
  readiness text,
  railway_domain_id text,
  dns_target text,
  routing_records jsonb,
  dns_status text,
  certificate_status text,
  failure_code text,
  failure_message text,
  created_at timestamptz,
  verified_at timestamptz,
  last_checked_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    if v_uid is null or not exists (
      select 1 from public.projects p
       where p.project_id = p_project_id and p.user_id = v_uid
    ) then
      raise exception 'project not found' using errcode = '42501';
    end if;
  end if;

  return query
    select d.hostname, d.status, d.verification_token, d.readiness, d.railway_domain_id, d.dns_target,
           d.routing_records, d.dns_status, d.certificate_status, d.failure_code,
           d.failure_message, d.created_at, d.verified_at, d.last_checked_at
      from public.project_custom_domains d
     where d.project_id = p_project_id
     order by d.created_at asc;
end;
$$;

revoke all on function public.list_customer_custom_domains(text) from public, anon;
grant execute on function public.list_customer_custom_domains(text)
  to authenticated, service_role;

-- Detach a hostname from a project. Owner or service role; the Railway domain is
-- removed by the server before this call when it is known.
create or replace function public.detach_customer_custom_domain(
  p_project_id text,
  p_hostname text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_hostname text := lower(trim(p_hostname));
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    if v_uid is null or not exists (
      select 1 from public.projects p
       where p.project_id = p_project_id and p.user_id = v_uid
    ) then
      raise exception 'project not found' using errcode = '42501';
    end if;
  end if;

  update public.customer_host_routes r
     set status = 'inactive', updated_at = now()
   where r.hostname = v_hostname
     and r.project_id = p_project_id;

  delete from public.project_custom_domains d
   where d.project_id = p_project_id and d.hostname = v_hostname;
  return found;
end;
$$;

revoke all on function public.detach_customer_custom_domain(text, text)
  from public, anon;
grant execute on function public.detach_customer_custom_domain(text, text)
  to authenticated, service_role;

-- ═══ Cleanup outbox RPCs ═════════════════════════════════════════════════════

create or replace function public.enqueue_hosting_cleanup(
  p_project_id text,
  p_kind text,
  p_hostname text,
  p_railway_project_id text,
  p_railway_service_id text,
  p_railway_environment_id text,
  p_railway_domain_ids text[]
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_id uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    if v_uid is null or not exists (
      select 1 from public.projects p
       where p.project_id = p_project_id and p.user_id = v_uid
    ) then
      raise exception 'project not found' using errcode = '42501';
    end if;
  end if;
  if p_kind is null or p_kind not in ('unpublish', 'delete') then
    raise exception 'invalid cleanup kind' using errcode = '22023';
  end if;
  if p_hostname is null or length(trim(p_hostname)) = 0 then
    raise exception 'invalid hostname' using errcode = '22023';
  end if;

  insert into public.hosting_cleanup_jobs (
    project_id, owner_id, kind, hostname, railway_project_id,
    railway_service_id, railway_environment_id, railway_domain_ids,
    state, next_attempt_at, updated_at
  ) values (
    p_project_id, v_uid, p_kind, lower(trim(p_hostname)),
    nullif(trim(p_railway_project_id), ''),
    nullif(trim(p_railway_service_id), ''),
    nullif(trim(p_railway_environment_id), ''),
    coalesce(p_railway_domain_ids, '{}'),
    'pending', now(), now()
  )
  on conflict (project_id, kind) where state in ('pending', 'running') do update
    set state = 'pending',
        hostname = excluded.hostname,
        railway_project_id = excluded.railway_project_id,
        railway_service_id = excluded.railway_service_id,
        railway_environment_id = excluded.railway_environment_id,
        railway_domain_ids = excluded.railway_domain_ids,
        -- A fresh enqueue supersedes any snapshot and lease from the old job;
        -- keeping a live lease here would strand the new teardown until expiry.
        lease_owner = null,
        lease_expires_at = null,
        last_error_code = null,
        last_error_summary = null,
        next_attempt_at = now(),
        updated_at = now()
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.enqueue_hosting_cleanup(text, text, text, text, text, text, text[])
  from public, anon;
grant execute on function public.enqueue_hosting_cleanup(text, text, text, text, text, text, text[])
  to authenticated, service_role;

-- Replace any uncommitted three-argument prototype so no unverified overload
-- remains callable by service_role.
drop function if exists public.claim_hosting_cleanup_jobs(text, integer, integer);
create or replace function public.claim_hosting_cleanup_jobs(
  p_claim_secret text,
  p_worker_id text,
  p_limit integer default 2,
  p_lease_seconds integer default 120
)
returns table(
  id uuid,
  project_id text,
  kind text,
  hostname text,
  railway_project_id text,
  railway_service_id text,
  railway_environment_id text,
  railway_domain_ids text[],
  attempts integer
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_worker text := trim(p_worker_id);
  v_limit integer := greatest(1, least(coalesce(p_limit, 2), 10));
  v_lease integer := greatest(30, least(coalesce(p_lease_seconds, 120), 600));
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  if v_worker is distinct from 'railway-generation-worker' then
    raise exception 'INVALID_WORKER' using errcode = '42501';
  end if;
  perform public.verify_generation_worker_claim(p_claim_secret, v_worker);

  return query
    with claimed as (
      select j.id
        from public.hosting_cleanup_jobs j
       where j.state in ('pending', 'running')
         and j.next_attempt_at <= now()
         and j.attempts < 100
         and (j.lease_expires_at is null or j.lease_expires_at < now())
       order by j.next_attempt_at asc
       limit v_limit
       for update skip locked
    )
    update public.hosting_cleanup_jobs j
       set state = 'running',
           lease_owner = v_worker,
           lease_expires_at = now() + make_interval(secs => v_lease),
           attempts = j.attempts + 1,
           updated_at = now()
      from claimed c
     where j.id = c.id
    returning j.id, j.project_id, j.kind, j.hostname, j.railway_project_id,
              j.railway_service_id, j.railway_environment_id,
              j.railway_domain_ids, j.attempts;
end;
$$;

revoke all on function public.claim_hosting_cleanup_jobs(text, text, integer, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.claim_hosting_cleanup_jobs(text, text, integer, integer)
  to service_role;

create or replace function public.finish_hosting_cleanup_job(
  p_id uuid,
  p_worker_id text,
  p_state text,
  p_delay_seconds integer,
  p_error_code text,
  p_error_summary text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_worker text := trim(p_worker_id);
  v_delay integer := greatest(0, least(coalesce(p_delay_seconds, 60), 3600));
  v_updated integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  if v_worker is distinct from 'railway-generation-worker' then
    raise exception 'INVALID_WORKER' using errcode = '42501';
  end if;
  if p_state is null or p_state not in ('done', 'pending', 'failed') then
    raise exception 'invalid cleanup state' using errcode = '22023';
  end if;

  update public.hosting_cleanup_jobs j
     set state = p_state,
         finished_at = case when p_state = 'done' then now() else null end,
         next_attempt_at = case when p_state = 'pending'
           then now() + make_interval(secs => v_delay) else j.next_attempt_at end,
         lease_owner = null,
         lease_expires_at = null,
         last_error_code = case when p_state = 'done' then null else left(p_error_code, 80) end,
         last_error_summary = case when p_state = 'done' then null else left(p_error_summary, 300) end,
         updated_at = now()
   where j.id = p_id
     and j.lease_owner = v_worker
     and j.lease_expires_at > now()
     and j.state = 'running';

  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

revoke all on function public.finish_hosting_cleanup_job(uuid, text, text, integer, text, text)
  from public, anon, authenticated;
grant execute on function public.finish_hosting_cleanup_job(uuid, text, text, integer, text, text)
  to service_role;

-- ═══ Current-mapping authority guard ═════════════════════════════════════════

-- The owner publish path may record provider ids and transient errors. A status
-- read is a projection only and performs no durable write. It may NOT turn its
-- own deployment live. Only the fenced, service-role worker write in
-- `apply_hosting_attempt_result` may assert ready/url/verified/published-at.
create or replace function public.guard_railway_deployment_mapping()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if coalesce(auth.role(), '') = 'service_role' then
    return new;
  end if;
  if old.provider is distinct from 'railway' and new.provider is distinct from 'railway' then
    return new;
  end if;

  if new.status is distinct from old.status and new.status = 'ready' then
    raise exception 'only the hosting worker may mark a deployment ready'
      using errcode = '42501';
  end if;
  if new.url is distinct from old.url and new.url is not null then
    raise exception 'only the hosting worker may publish a live url'
      using errcode = '42501';
  end if;
  if new.last_published_at is distinct from old.last_published_at
     and new.last_published_at is not null then
    raise exception 'only the hosting worker may record a published time'
      using errcode = '42501';
  end if;
  if new.mavly_domain_status is distinct from old.mavly_domain_status
     and new.mavly_domain_status = 'verified' then
    raise exception 'only the hosting worker may verify a deployment domain'
      using errcode = '42501';
  end if;
  if new.source_commit_sha is distinct from old.source_commit_sha
     and old.source_commit_sha is not null
     and new.source_commit_sha is not null then
    raise exception 'a published source commit cannot be replaced by an owner write'
      using errcode = '42501';
  end if;

  return new;
end;
$$;

revoke all on function public.guard_railway_deployment_mapping()
  from public, anon, authenticated;
grant execute on function public.guard_railway_deployment_mapping() to service_role;

drop trigger if exists guard_railway_deployment_mapping on public.project_deployments;
create trigger guard_railway_deployment_mapping
  before update on public.project_deployments
  for each row execute function public.guard_railway_deployment_mapping();

commit;
