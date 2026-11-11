-- Live runtime preview — framework expansion and live file sync.
--
-- Additive and forward-only. Apply after 34.
--
-- 1. The runtime framework check now accepts the frameworks this deployment can
--    actually execute: React + Vite, Next.js and Expo + React Native Web. An
--    unknown value is still refused by the database.
-- 2. `sync_runtime_sandbox` lets an owner copy changed authoritative files into
--    an ALREADY `ready` sandbox and record the new source hash. It cannot change
--    the lifecycle state, the preview URL, the port or the provider reference,
--    so it cannot fabricate readiness or resurrect a terminal session.
-- 3. Schema marker is bumped to 57.
--
-- ⚠️ It does not change project_files, generation, credits, images, verification
-- or deployment. The sandbox remains a disposable runtime, never a source of
-- truth.

begin;

alter table public.project_runtime_sandboxes
  drop constraint if exists project_runtime_sandboxes_framework_check;

alter table public.project_runtime_sandboxes
  add constraint project_runtime_sandboxes_framework_check
  check (framework in ('react_vite', 'nextjs', 'expo_web'));

comment on column public.project_runtime_sandboxes.framework is
  'The framework adapter that owns the fixed dev command: react_vite, nextjs or expo_web. Authenticated users cannot write it; it is chosen by server-side detection.';

-- ── Live file sync (HMR) ────────────────────────────────────────────────────

create or replace function public.sync_runtime_sandbox(
  p_id uuid,
  p_source_hash text,
  p_synced_paths jsonb,
  p_logs text,
  p_diagnostics jsonb,
  p_extend_seconds integer
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.project_runtime_sandboxes;
  v_paths jsonb;
  v_diagnostics jsonb;
begin
  select * into v_row
  from public.project_runtime_sandboxes s
  where s.id = p_id;

  if v_row.id is null then
    return null;
  end if;
  if not public.runtime_sandbox_caller_owns_project(v_row.project_id) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;

  -- Sync only ever updates a live, ready session. A terminal or in-flight row
  -- is never modified by this RPC.
  if v_row.state <> 'ready' then
    raise exception 'RUNTIME_STATE_TRANSITION_INVALID' using errcode = 'P0001';
  end if;

  if p_source_hash is null or p_source_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'RUNTIME_SOURCE_INVALID' using errcode = '22023';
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
     and length(p_diagnostics::text) <= 200000 then
    v_diagnostics := p_diagnostics;
  else
    v_diagnostics := null;
  end if;

  update public.project_runtime_sandboxes s
  set source_hash = p_source_hash,
      synced_paths = coalesce(v_paths, s.synced_paths),
      logs = case when p_logs is null then s.logs else left(p_logs, 16384) end,
      diagnostics = coalesce(v_diagnostics, s.diagnostics),
      updated_at = now(),
      last_activity_at = now(),
      expires_at = case
        when coalesce(p_extend_seconds, 0) > 0 then
          least(
            s.created_at + make_interval(secs => s.max_lifetime_seconds),
            greatest(s.expires_at, now() + make_interval(secs => least(greatest(p_extend_seconds, 0), 600)))
          )
        else s.expires_at
      end
  where s.id = p_id
  returning * into v_row;

  return public.runtime_sandbox_json(v_row);
end;
$$;

comment on function public.sync_runtime_sandbox(uuid, text, jsonb, text, jsonb, integer) is
  'Owner-checked live-file sync: records the new source hash and synced paths of an already-ready sandbox. It never changes state, port, preview URL or provider reference.';

revoke all on function public.sync_runtime_sandbox(uuid, text, jsonb, text, jsonb, integer) from public;
revoke all on function public.sync_runtime_sandbox(uuid, text, jsonb, text, jsonb, integer) from anon;
grant execute on function public.sync_runtime_sandbox(uuid, text, jsonb, text, jsonb, integer) to authenticated, service_role;

-- ── Schema marker ───────────────────────────────────────────────────────────

create or replace function public.runtime_sandbox_schema_version()
returns integer
language sql
stable
as $$ select 57 $$;

comment on function public.runtime_sandbox_schema_version() is
  'Schema marker 57: live runtime preview frameworks and live file sync (migration 57).';

revoke all on function public.runtime_sandbox_schema_version() from public;
revoke all on function public.runtime_sandbox_schema_version() from anon;
grant execute on function public.runtime_sandbox_schema_version() to authenticated, service_role;

commit;
