-- Live runtime preview hardening (schema marker 64).
--
-- Additive and forward-only. Apply after 58.
--
-- This migration closes the reliability findings that must be enforced in the
-- database, not only in the service:
--
--   · H1  Admission now has a platform-wide active ceiling and a per-user
--         creation-rate window, checked under advisory locks in one transaction.
--   · H3  Lifecycle writes become server-authoritative: `update_runtime_sandbox`
--         is no longer executable by `authenticated`. Owner start/stop/sync stay
--         owner-checked; a browser cannot move a lifecycle row any more.
--   · M11 `fail_stale_runtime_sandboxes` recovers a start that stopped recording
--         progress, using a server-supplied derived threshold.
--   · M10 `runtime_sandbox_cleanup_backlog` exposes the outbox state so a queue
--         that is not draining is observable.
--   · L4  Advisory lock keys use 64-bit `hashtextextended` instead of 32-bit
--         `hashtext`, which could collide across users/projects.
--   · L6  The lifetime sweep no longer expires `stopping` rows; only confirmed
--         provider cleanup may finalize a stop.
--   · L2  A stored preview URL must be an exact `https://<label>.e2b.app` host
--         whose label belongs to the port Mavly started.
--
-- ⚠️ IT DOES NOT TOUCH project_files, GENERATION, CREDITS, IMAGES, VERIFICATION
-- OR DEPLOYMENT. It adds no table, drops no column and deletes no row.
--
-- Rollback: `begin_runtime_sandbox` (7 arguments) still exists and remains
-- executable by `authenticated`, so an older application version keeps starting
-- previews without the new admission ceilings. To restore the previous write
-- grant, `grant execute on function public.update_runtime_sandbox(...) to
-- authenticated;` and re-apply migration 58's function bodies. The new functions
-- can simply be dropped; no data depends on them.

begin;

-- ── H1 / L4: atomic admission with a global ceiling and a rate window ────────

create or replace function public.begin_runtime_sandbox_v2(
  p_project_id text,
  p_run_id uuid,
  p_provider text,
  p_framework text,
  p_source_hash text,
  p_max_lifetime_seconds integer,
  p_max_active_per_user integer,
  p_max_active_global integer,
  p_creations_per_window integer,
  p_creation_window_seconds integer
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_project_type text;
  v_row public.project_runtime_sandboxes;
  v_active_user integer := 0;
  v_active_global integer := 0;
  v_creations integer := 0;
  v_lifetime integer;
  v_global_cap integer;
  v_user_cap integer;
  v_rate_cap integer;
  v_window integer;
begin
  if not public.runtime_sandbox_caller_owns_project(p_project_id) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;

  select p.project_type into v_project_type
  from public.projects p
  where p.project_id = p_project_id;

  if v_project_type is null then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;
  if v_project_type <> 'website' then
    raise exception 'RUNTIME_PROJECT_TYPE_UNSUPPORTED' using errcode = '22023';
  end if;

  if p_source_hash is not null and p_source_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'RUNTIME_SOURCE_INVALID' using errcode = '22023';
  end if;

  v_lifetime := least(3600, greatest(120, coalesce(p_max_lifetime_seconds, 1800)));
  v_user_cap := least(5, greatest(1, coalesce(p_max_active_per_user, 2)));
  v_global_cap := greatest(1, coalesce(p_max_active_global, 20));
  v_rate_cap := greatest(1, coalesce(p_creations_per_window, 10));
  v_window := greatest(60, least(86400, coalesce(p_creation_window_seconds, 3600)));

  -- ⚠️ FIXED LOCK ORDER: project → user → platform. Every admission uses the
  -- same order, so two callers cannot deadlock. 64-bit keys avoid the 32-bit
  -- `hashtext` collision that could make unrelated projects share a lock.
  perform pg_advisory_xact_lock(hashtextextended('mavly_runtime_sandbox:' || p_project_id, 0));
  perform pg_advisory_xact_lock(
    hashtextextended('mavly_runtime_sandbox_user:' || coalesce(v_uid::text, 'service'), 0)
  );
  perform pg_advisory_xact_lock(hashtextextended('mavly_runtime_sandbox_global', 0));

  -- Reuse wins: an already-active sandbox for this project is returned without
  -- consuming a creation or a global slot.
  select * into v_row
  from public.project_runtime_sandboxes s
  where s.project_id = p_project_id
    and s.state in ('provisioning','syncing','installing','starting','ready','stopping')
  order by s.created_at desc
  limit 1;

  if v_row.id is not null then
    return jsonb_build_object('created', false, 'sandbox', public.runtime_sandbox_json(v_row));
  end if;

  -- Per-user active quota.
  select count(*) into v_active_user
  from public.project_runtime_sandboxes s
  join public.projects p on p.project_id = s.project_id
  where p.user_id = v_uid
    and s.state in ('provisioning','syncing','installing','starting','ready','stopping');

  if v_active_user >= v_user_cap then
    raise exception 'RUNTIME_SANDBOX_QUOTA' using errcode = 'P0001';
  end if;

  -- Per-user creation-rate window (counts every created sandbox, whatever its
  -- current state, because the provider cost was already paid).
  select count(*) into v_creations
  from public.project_runtime_sandboxes s
  where s.user_id = v_uid
    and s.created_at > now() - make_interval(secs => v_window);

  if v_creations >= v_rate_cap then
    raise exception 'RUNTIME_SANDBOX_RATE_LIMITED' using errcode = 'P0001';
  end if;

  -- Platform-wide active ceiling. This is an OPERATOR ASSUMPTION about the
  -- provider account's concurrency budget, not a Mavly product limit; it is
  -- supplied by configuration, never by the browser.
  select count(*) into v_active_global
  from public.project_runtime_sandboxes s
  where s.state in ('provisioning','syncing','installing','starting','ready','stopping');

  if v_active_global >= v_global_cap then
    raise exception 'RUNTIME_PLATFORM_CAPACITY' using errcode = 'P0001';
  end if;

  if p_run_id is not null and not exists (
    select 1 from public.project_runs r
    where r.id = p_run_id and r.project_id = p_project_id
  ) then
    p_run_id := null;
  end if;

  insert into public.project_runtime_sandboxes (
    project_id, user_id, run_id, provider, framework, state,
    source_hash, max_lifetime_seconds, expires_at
  ) values (
    p_project_id, v_uid, p_run_id,
    coalesce(nullif(p_provider, ''), 'e2b'),
    coalesce(nullif(p_framework, ''), 'react_vite'),
    'provisioning',
    p_source_hash,
    v_lifetime,
    now() + make_interval(secs => v_lifetime)
  )
  returning * into v_row;

  return jsonb_build_object('created', true, 'sandbox', public.runtime_sandbox_json(v_row));
end;
$$;

comment on function public.begin_runtime_sandbox_v2(text, uuid, text, text, text, integer, integer, integer, integer, integer) is
  'Atomic runtime-sandbox admission: per-project reuse, per-user active quota, per-user creation-rate window and a platform-wide active ceiling under 64-bit advisory locks.';

-- ── H3 / L2: server-authoritative lifecycle writes and exact preview host ───

create or replace function public.update_runtime_sandbox(
  p_id uuid,
  p_state text,
  p_sandbox_id text,
  p_port integer,
  p_preview_url text,
  p_failure_code text,
  p_failure_reason text,
  p_logs text,
  p_diagnostics jsonb,
  p_synced_paths jsonb,
  p_install_ms integer,
  p_startup_ms integer,
  p_extend_seconds integer
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.project_runtime_sandboxes;
  v_state text := nullif(btrim(coalesce(p_state, '')), '');
  v_terminal text[] := array['stopped','expired','failed'];
  v_paths jsonb;
  v_diagnostics jsonb;
  v_port integer;
  v_host text;
  v_label text;
begin
  -- H3: only the trusted server may write a lifecycle row. The owner still
  -- starts, stops and syncs through owner-checked RPCs; it can no longer move
  -- `provisioning → ready` itself.
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'SERVICE_ROLE_REQUIRED' using errcode = '42501';
  end if;

  select * into v_row
  from public.project_runtime_sandboxes s
  where s.id = p_id;

  if v_row.id is null then
    return null;
  end if;
  if not public.runtime_sandbox_caller_owns_project(v_row.project_id) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;

  if v_state is not null and v_state not in (
    'provisioning','syncing','installing','starting','ready',
    'stopping','stopped','expired','failed'
  ) then
    raise exception 'RUNTIME_STATE_INVALID' using errcode = '22023';
  end if;

  -- A terminal outcome is final. A late provider response may not resurrect it.
  if v_row.state = any(v_terminal) and coalesce(v_state, v_row.state) <> v_row.state then
    raise exception 'RUNTIME_SANDBOX_TERMINAL' using errcode = 'P0001';
  end if;

  -- Every non-terminal transition must follow the fixed table; a forged
  -- `provisioning -> ready` update is rejected even from the owner's own client.
  if v_state is not null
     and v_state <> v_row.state
     and not public.runtime_sandbox_transition_allowed(v_row.state, v_state) then
    raise exception 'RUNTIME_STATE_TRANSITION_INVALID' using errcode = 'P0001';
  end if;

  if p_sandbox_id is not null and p_sandbox_id !~ '^[A-Za-z0-9_-]{1,128}$' then
    raise exception 'RUNTIME_SANDBOX_ID_INVALID' using errcode = '22023';
  end if;
  if p_port is not null and (p_port < 1024 or p_port > 65535) then
    raise exception 'RUNTIME_PORT_INVALID' using errcode = '22023';
  end if;

  -- L2: the stored preview URL must be an EXACT provider host
  -- (`https://<label>.e2b.app`, no path/query/credentials) AND its label must
  -- belong to the port Mavly started. A URL for another port is refused.
  if p_preview_url is not null then
    if length(p_preview_url) > 400
       or p_preview_url !~ '^https://[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.e2b\.app$' then
      raise exception 'RUNTIME_PREVIEW_INVALID' using errcode = '22023';
    end if;
    v_port := coalesce(p_port, v_row.port);
    if v_port is null then
      raise exception 'RUNTIME_PREVIEW_INVALID' using errcode = '22023';
    end if;
    v_host := split_part(p_preview_url, '://', 2);
    v_label := split_part(v_host, '.', 1);
    if v_label <> v_port::text and v_label not like (v_port::text || '-%') then
      raise exception 'RUNTIME_PREVIEW_INVALID' using errcode = '22023';
    end if;
  end if;

  if p_synced_paths is not null and jsonb_typeof(p_synced_paths) = 'array' then
    select coalesce(jsonb_agg(value), '[]'::jsonb) into v_paths
    from (
      select value
      from jsonb_array_elements(p_synced_paths)
      where jsonb_typeof(value) = 'string'
      limit 1000
    ) limited;
  else
    v_paths := null;
  end if;

  if p_diagnostics is not null and jsonb_typeof(p_diagnostics) = 'object'
     and length(p_diagnostics::text) <= 8000 then
    v_diagnostics := p_diagnostics;
  else
    v_diagnostics := null;
  end if;

  update public.project_runtime_sandboxes s
  set state = coalesce(v_state, s.state),
      provider_sandbox_id = coalesce(p_sandbox_id, s.provider_sandbox_id),
      port = coalesce(p_port, s.port),
      preview_url = coalesce(p_preview_url, s.preview_url),
      failure_code = coalesce(nullif(left(btrim(coalesce(p_failure_code, '')), 64), ''), s.failure_code),
      failure_reason = coalesce(nullif(left(btrim(coalesce(p_failure_reason, '')), 300), ''), s.failure_reason),
      logs = case when p_logs is null then s.logs else left(p_logs, 16384) end,
      diagnostics = coalesce(v_diagnostics, s.diagnostics),
      synced_paths = coalesce(v_paths, s.synced_paths),
      install_ms = coalesce(p_install_ms, s.install_ms),
      startup_ms = coalesce(p_startup_ms, s.startup_ms),
      command_count = least(200, s.command_count + 1),
      updated_at = now(),
      last_activity_at = now(),
      expires_at = case
        when coalesce(p_extend_seconds, 0) > 0 then
          least(
            s.created_at + make_interval(secs => s.max_lifetime_seconds),
            greatest(s.expires_at, now() + make_interval(secs => least(greatest(p_extend_seconds, 0), 600)))
          )
        else s.expires_at
      end,
      stopped_at = case
        when coalesce(v_state, s.state) in ('stopped','expired','failed') then
          coalesce(s.stopped_at, now())
        else s.stopped_at
      end
  where s.id = p_id
  returning * into v_row;

  return public.runtime_sandbox_json(v_row);
end;
$$;

comment on function public.update_runtime_sandbox(uuid, text, text, integer, text, text, text, text, jsonb, jsonb, integer, integer, integer) is
  'Server-role-only validated lifecycle write. Terminal rows cannot transition again; the preview host must be an exact provider host for the configured port.';

-- ── L6: lifetime expiry never finalizes a stopping row ──────────────────────

create or replace function public.expire_runtime_sandboxes(p_limit integer default 20)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_rows jsonb;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'SERVICE_ROLE_REQUIRED' using errcode = '42501';
  end if;

  with picked as materialized (
    select s.id, s.project_id, s.provider_sandbox_id
    from public.project_runtime_sandboxes s
    -- `stopping` is deliberately absent: the cleanup outbox owns its final
    -- state, so an expiry sweep cannot turn a pending stop into `expired`.
    where s.state in ('provisioning', 'syncing', 'installing', 'starting', 'ready')
      and s.expires_at < now()
    order by s.expires_at asc
    limit least(50, greatest(1, coalesce(p_limit, 20)))
    for update skip locked
  ),
  queued as (
    insert into public.runtime_sandbox_cleanup_jobs (
      sandbox_id, project_id, runtime_sandbox_id, reason
    )
    select p.provider_sandbox_id, p.project_id, p.id, 'expired'
    from picked p
    where p.provider_sandbox_id is not null
    on conflict (sandbox_id) do nothing
  ),
  expired as (
    update public.project_runtime_sandboxes s
    set state = 'expired',
        failure_code = coalesce(s.failure_code, 'EXPIRED'),
        failure_reason = coalesce(s.failure_reason, 'The sandbox reached its lifetime limit.'),
        updated_at = now(),
        stopped_at = coalesce(s.stopped_at, now())
    from picked p
    where s.id = p.id
    returning s.*
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', e.id,
    'projectId', e.project_id,
    'sandboxId', e.provider_sandbox_id
  )), '[]'::jsonb)
  into v_rows
  from expired e;

  -- Recover cleanupPending rows created by an old deployment or a transient
  -- enqueue failure, without changing their terminal failure state.
  insert into public.runtime_sandbox_cleanup_jobs (
    sandbox_id, project_id, runtime_sandbox_id, reason
  )
  select s.provider_sandbox_id, s.project_id, s.id, 'start_failed'
  from public.project_runtime_sandboxes s
  where s.provider_sandbox_id is not null
    and s.state in ('failed', 'expired')
    and s.diagnostics ->> 'cleanupIncomplete' = 'true'
  on conflict (sandbox_id) do nothing;

  return v_rows;
end;
$$;

-- ── M11: stale-start recovery using a server-derived threshold ──────────────

create or replace function public.fail_stale_runtime_sandboxes(
  p_stale_seconds integer,
  p_limit integer default 10
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_rows jsonb;
  v_threshold integer := least(86400, greatest(60, coalesce(p_stale_seconds, 300)));
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'SERVICE_ROLE_REQUIRED' using errcode = '42501';
  end if;

  with picked as materialized (
    select
      s.id,
      s.project_id,
      s.provider_sandbox_id,
      greatest(0, extract(epoch from (now() - s.updated_at))::integer) as stale_seconds
    from public.project_runtime_sandboxes s
    where s.state in ('provisioning', 'syncing', 'installing', 'starting')
      and s.updated_at < now() - make_interval(secs => v_threshold)
    order by s.updated_at asc
    limit least(50, greatest(1, coalesce(p_limit, 10)))
    for update skip locked
  ),
  queued as (
    insert into public.runtime_sandbox_cleanup_jobs (
      sandbox_id, project_id, runtime_sandbox_id, reason
    )
    select p.provider_sandbox_id, p.project_id, p.id, 'start_failed'
    from picked p
    where p.provider_sandbox_id is not null
    on conflict (sandbox_id) do nothing
  ),
  failed as (
    update public.project_runtime_sandboxes s
    set state = 'failed',
        failure_code = coalesce(s.failure_code, 'STALE_START'),
        failure_reason = coalesce(s.failure_reason, 'The sandbox start stopped recording progress.'),
        updated_at = now(),
        stopped_at = coalesce(s.stopped_at, now()),
        diagnostics = s.diagnostics || jsonb_build_object(
          'cleanupIncomplete', s.provider_sandbox_id is not null,
          'staleRecoveredAt', now()
        )
    from picked p
    where s.id = p.id
    returning s.*, p.stale_seconds
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', f.id,
    'projectId', f.project_id,
    'sandboxId', f.provider_sandbox_id,
    'staleSeconds', f.stale_seconds
  )), '[]'::jsonb)
  into v_rows
  from failed f;

  return v_rows;
end;
$$;

comment on function public.fail_stale_runtime_sandboxes(integer, integer) is
  'Service-role-only stale-start recovery. Marks rows that stopped recording progress as failed and queues any provider sandbox for cleanup.';

-- ── M10: observable cleanup-outbox backlog ─────────────────────────────────

create or replace function public.runtime_sandbox_cleanup_backlog()
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_pending integer;
  v_processing integer;
  v_oldest integer;
  v_attempts integer;
  v_expired_leases integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'SERVICE_ROLE_REQUIRED' using errcode = '42501';
  end if;

  select
    count(*) filter (where status = 'pending'),
    count(*) filter (where status = 'processing'),
    coalesce(max(extract(epoch from (now() - created_at))) filter (where status <> 'completed'), 0)::integer,
    coalesce(max(attempts) filter (where status <> 'completed'), 0),
    count(*) filter (where status = 'processing' and lease_expires_at < now())
  into v_pending, v_processing, v_oldest, v_attempts, v_expired_leases
  from public.runtime_sandbox_cleanup_jobs;

  return jsonb_build_object(
    'pending', v_pending,
    'processing', v_processing,
    'oldestSeconds', greatest(0, v_oldest),
    'failedAttempts', v_attempts,
    'expiredLeases', v_expired_leases
  );
end;
$$;

comment on function public.runtime_sandbox_cleanup_backlog() is
  'Service-role-only cleanup-outbox backlog snapshot for operator alerting. It never deletes or mutates a job.';

-- ── Grants ──────────────────────────────────────────────────────────────────

revoke all on function public.begin_runtime_sandbox_v2(text, uuid, text, text, text, integer, integer, integer, integer, integer) from public, anon;
grant execute on function public.begin_runtime_sandbox_v2(text, uuid, text, text, text, integer, integer, integer, integer, integer) to authenticated, service_role;

revoke all on function public.update_runtime_sandbox(uuid, text, text, integer, text, text, text, text, jsonb, jsonb, integer, integer, integer) from public, anon, authenticated;
grant execute on function public.update_runtime_sandbox(uuid, text, text, integer, text, text, text, text, jsonb, jsonb, integer, integer, integer) to service_role;

revoke all on function public.fail_stale_runtime_sandboxes(integer, integer) from public, anon, authenticated;
grant execute on function public.fail_stale_runtime_sandboxes(integer, integer) to service_role;

revoke all on function public.runtime_sandbox_cleanup_backlog() from public, anon, authenticated;
grant execute on function public.runtime_sandbox_cleanup_backlog() to service_role;

create or replace function public.runtime_sandbox_schema_version()
returns integer
language sql
stable
as $$ select 64 $$;

comment on function public.runtime_sandbox_schema_version() is
  'Schema marker 64: runtime admission hardening, server-authoritative lifecycle writes and stale/backlog recovery (migration 64).';

revoke all on function public.runtime_sandbox_schema_version() from public, anon;
grant execute on function public.runtime_sandbox_schema_version() to authenticated, service_role;

commit;
