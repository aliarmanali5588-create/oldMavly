-- ═══ 97 — GENERATION RUNTIME CONSOLE (OBSERVABILITY ONLY) ════════════════════
--
-- WHY THIS EXISTS
--
-- Migration 80's `agent_activity_events` journal is the durable, owner-scoped,
-- Realtime-published record of real execution activity. It already has a
-- deterministic id, a database-owned sequence, lease fencing (migration 89) and
-- owner-derived RLS. It does not carry the dimensions the Runtime Console needs
-- to diagnose a run: severity, a stable event name, the originating request,
-- the provider attempt, the agent/provider/model, a measured duration, an error
-- code and bounded metadata.
--
-- This migration extends that SAME journal. It does not create a second event
-- table, a second queue, a second sequence authority or a second writer path.
-- It is purely additive:
--
--   · nullable/defaulted columns on `agent_activity_events`;
--   · indexes for run-scoped and request-scoped inspection;
--   · SELECT column grants for the existing owner RLS policy;
--   · one service-role-only, lease-fenced enriched append RPC. The migration-89
--     RPC is left untouched, so the existing application version keeps working
--     during a rolling deploy;
--   · one capability marker.
--
-- WHAT IT DOES NOT DO
--
--   · No generation, queue, lease, retry, credit, payment, snapshot,
--     verification, runtime, hosting or deployment behaviour changes.
--   · No existing row, column, constraint, policy, grant or publication is
--     removed or rewritten.
--   · No prompt, generated source, provider body, credential, header or email
--     is stored. `metadata` is written by the trusted server path only and is
--     bounded/redacted there; the constraints below enforce the bound.
--
-- Dependencies: 10, 16, 80, 89. Apply after 96. Additive and non-destructive.

begin;

-- ── 1. Enriched, optional columns on the existing journal ───────────────────

alter table public.agent_activity_events
  add column if not exists severity text not null default 'info',
  add column if not exists event_name text,
  add column if not exists request_id text,
  add column if not exists attempt_id text,
  add column if not exists agent text,
  add column if not exists provider text,
  add column if not exists model text,
  add column if not exists duration_ms integer,
  add column if not exists error_code text,
  add column if not exists metadata jsonb not null default '{}'::jsonb;

alter table public.agent_activity_events
  drop constraint if exists agent_activity_events_severity_check;
alter table public.agent_activity_events
  add constraint agent_activity_events_severity_check
  check (severity in ('debug', 'info', 'warn', 'error'));

alter table public.agent_activity_events
  drop constraint if exists agent_activity_events_duration_check;
alter table public.agent_activity_events
  add constraint agent_activity_events_duration_check
  check (duration_ms is null or duration_ms >= 0);

-- Stable dotted event name, for example `ai.request.completed`. It is a display
-- and filtering label only; `event_type`/`stage` remain the execution truth.
alter table public.agent_activity_events
  drop constraint if exists agent_activity_events_event_name_check;
alter table public.agent_activity_events
  add constraint agent_activity_events_event_name_check
  check (
    event_name is null
    or event_name ~ '^[a-z0-9][a-z0-9._-]{0,95}$'
  );

alter table public.agent_activity_events
  drop constraint if exists agent_activity_events_request_id_check;
alter table public.agent_activity_events
  add constraint agent_activity_events_request_id_check
  check (request_id is null or char_length(request_id) between 1 and 128);

alter table public.agent_activity_events
  drop constraint if exists agent_activity_events_attempt_id_check;
alter table public.agent_activity_events
  add constraint agent_activity_events_attempt_id_check
  check (attempt_id is null or char_length(attempt_id) between 1 and 200);

alter table public.agent_activity_events
  drop constraint if exists agent_activity_events_agent_check;
alter table public.agent_activity_events
  add constraint agent_activity_events_agent_check
  check (agent is null or char_length(agent) between 1 and 64);

alter table public.agent_activity_events
  drop constraint if exists agent_activity_events_provider_check;
alter table public.agent_activity_events
  add constraint agent_activity_events_provider_check
  check (provider is null or char_length(provider) between 1 and 64);

alter table public.agent_activity_events
  drop constraint if exists agent_activity_events_model_check;
alter table public.agent_activity_events
  add constraint agent_activity_events_model_check
  check (model is null or char_length(model) between 1 and 200);

alter table public.agent_activity_events
  drop constraint if exists agent_activity_events_error_code_check;
alter table public.agent_activity_events
  add constraint agent_activity_events_error_code_check
  check (error_code is null or char_length(error_code) between 1 and 120);

alter table public.agent_activity_events
  drop constraint if exists agent_activity_events_metadata_check;
alter table public.agent_activity_events
  add constraint agent_activity_events_metadata_check
  check (
    jsonb_typeof(metadata) = 'object'
    and pg_column_size(metadata) <= 65536
  );

comment on column public.agent_activity_events.severity is
  'Console log level. Derived from the real status when the producer does not supply one; never a fabricated severity.';
comment on column public.agent_activity_events.event_name is
  'Stable dotted label (generation.started, ai.request.completed, ...). Display/filter only; never execution authority.';
comment on column public.agent_activity_events.request_id is
  'The originating request correlation id. Reuses project_runs.trace_id; never a browser-supplied or secret value.';
comment on column public.agent_activity_events.attempt_id is
  'The provider-attempt or invocation-attempt identity this event belongs to, when one exists.';
comment on column public.agent_activity_events.agent is
  'The role that performed the work (planner, coder, reviewer, ...), when a real role exists.';
comment on column public.agent_activity_events.provider is
  'The provider boundary (openrouter), when a real provider call occurred.';
comment on column public.agent_activity_events.model is
  'The model actually used, when the provider reported/confirmed one.';
comment on column public.agent_activity_events.duration_ms is
  'Measured duration of the operation this event describes. NULL when no real measurement exists.';
comment on column public.agent_activity_events.error_code is
  'Machine-readable failure code when this event records a real failure. NULL otherwise.';
comment on column public.agent_activity_events.metadata is
  'Bounded, redacted diagnostic metadata written by the trusted server path. Never prompts, source bodies, credentials or provider payloads.';

-- ── 2. Inspection indexes ───────────────────────────────────────────────────

create index if not exists agent_activity_events_run_occurred_idx
  on public.agent_activity_events (run_id, occurred_at);

create index if not exists agent_activity_events_run_severity_idx
  on public.agent_activity_events (run_id, severity);

create index if not exists agent_activity_events_request_idx
  on public.agent_activity_events (request_id)
  where request_id is not null;

create index if not exists agent_activity_events_run_stage_idx
  on public.agent_activity_events (run_id, stage);

-- Historical inspector: one project's runs, newest first.
create index if not exists project_runs_project_started_idx
  on public.project_runs (project_id, started_at desc);

-- Per-run AI usage aggregation.
create index if not exists ai_usage_attempts_run_started_idx
  on public.ai_usage_attempts (run_id, started_at);

-- ── 3. Owner-facing reads ───────────────────────────────────────────────────
-- Migration 80 granted SELECT on an explicit column list. New columns must be
-- granted explicitly too, otherwise PostgREST's `select=*` fails for the owner.
-- The existing owner RLS policy remains the only row filter.
grant select (
  severity, event_name, request_id, attempt_id, agent, provider, model,
  duration_ms, error_code, metadata
) on public.agent_activity_events to authenticated;

-- ── 4. Enriched, lease-fenced append RPC ────────────────────────────────────
--
-- Same invariants as migration 89's allocator: the run row is locked, the
-- journal is the sequence authority, the fencing token/expiry is checked, an
-- exact replay is an acknowledged duplicate, a conflicting replay is refused,
-- and a finished run accepts no new event. The only difference is that the
-- enriched columns are persisted in the same transaction.
--
-- The RPC is a NEW name. Migration 89's function is not replaced or dropped, so
-- an application instance that has not yet switched writers cannot break.

create or replace function public.append_generation_runtime_event(
  p_run_id uuid,
  p_conversation_id uuid,
  p_project_id text,
  p_sequence integer,
  p_step_id text,
  p_parent_step_id text,
  p_event_type text,
  p_event_name text,
  p_stage text,
  p_status text,
  p_severity text,
  p_occurred_at timestamptz,
  p_locale text,
  p_target text,
  p_message_key text,
  p_message_params jsonb,
  p_safe_details jsonb,
  p_evidence jsonb,
  p_request_id text,
  p_attempt_id text,
  p_agent text,
  p_provider text,
  p_model text,
  p_duration_ms integer,
  p_error_code text,
  p_metadata jsonb,
  p_lease_token uuid default null,
  p_claimed_at timestamptz default null,
  p_lease_seconds integer default 420
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_run public.project_runs%rowtype;
  v_sequence integer;
  v_existing public.agent_activity_events%rowtype;
  v_id text;
  v_now timestamptz := now();
  v_lease_seconds integer := greatest(60, least(coalesce(p_lease_seconds, 420), 900));
  v_severity text := coalesce(nullif(p_severity, ''), 'info');
  v_metadata jsonb := coalesce(p_metadata, '{}'::jsonb);
begin
  -- Only the trusted server path may call this. No owner INSERT grant exists.
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  if v_severity not in ('debug', 'info', 'warn', 'error') then
    raise exception 'INVALID_SEVERITY' using errcode = '22023';
  end if;

  if jsonb_typeof(v_metadata) <> 'object' or pg_column_size(v_metadata) > 65536 then
    raise exception 'INVALID_METADATA' using errcode = '22023';
  end if;

  select * into v_run
  from public.project_runs
  where id = p_run_id
  for update;

  if not found then
    raise exception 'RUN_NOT_FOUND' using errcode = 'P0002';
  end if;

  -- Lease fencing: identical to the allocation authority in migration 89.
  if p_lease_token is not null then
    if v_run.lease_token is null or v_run.lease_token <> p_lease_token then
      raise exception 'LEASE_LOST' using errcode = 'P0001';
    end if;
    if v_run.lease_expires_at is not null and v_run.lease_expires_at < v_now then
      raise exception 'LEASE_LOST' using errcode = 'P0001';
    end if;
  elsif p_claimed_at is not null then
    if v_run.claimed_at is null
       or v_run.claimed_at <> p_claimed_at
       or v_run.lease_token is not null then
      raise exception 'RUN_SUPERSEDED' using errcode = 'P0001';
    end if;
  else
    raise exception 'LEASE_LOST' using errcode = 'P0001';
  end if;

  v_id := p_run_id::text || ':' || p_sequence::text;

  select * into v_existing
  from public.agent_activity_events
  where id = v_id;

  if found then
    if v_existing.run_id = p_run_id
       and v_existing.conversation_id is not distinct from p_conversation_id
       and v_existing.project_id is not distinct from p_project_id
       and v_existing.sequence = p_sequence
       and v_existing.step_id is not distinct from p_step_id
       and v_existing.parent_step_id is not distinct from p_parent_step_id
       and v_existing.event_type = p_event_type
       and v_existing.stage = p_stage
       and v_existing.status = p_status
       and v_existing.locale = p_locale
       and v_existing.target = p_target
       and v_existing.message_key = p_message_key
       and v_existing.occurred_at = p_occurred_at
       and v_existing.message_params = coalesce(p_message_params, '{}'::jsonb)
       and v_existing.safe_details = coalesce(p_safe_details, '{}'::jsonb)
       and v_existing.evidence = coalesce(p_evidence, '{}'::jsonb) then
      return jsonb_build_object(
        'status', 'duplicate',
        'inserted', false,
        'sequence', v_existing.sequence,
        'id', v_existing.id
      );
    end if;
    raise exception 'SEQUENCE_CONFLICT' using errcode = 'P0001';
  end if;

  if v_run.finished_at is not null then
    raise exception 'RUN_FINISHED' using errcode = 'P0001';
  end if;

  select coalesce(max(sequence), 0) + 1 into v_sequence
  from public.agent_activity_events
  where run_id = p_run_id;

  if p_sequence <> v_sequence then
    raise exception 'SEQUENCE_STALE' using errcode = 'P0001';
  end if;

  insert into public.agent_activity_events (
    id, schema_version, run_id, conversation_id, project_id, sequence,
    step_id, parent_step_id, event_type, stage, status, occurred_at,
    locale, target, message_key, message_params, safe_details, evidence,
    severity, event_name, request_id, attempt_id, agent, provider, model,
    duration_ms, error_code, metadata
  ) values (
    v_id, 1, p_run_id, p_conversation_id, p_project_id, v_sequence,
    p_step_id, p_parent_step_id, p_event_type, p_stage, p_status, p_occurred_at,
    p_locale, p_target, p_message_key,
    coalesce(p_message_params, '{}'::jsonb),
    coalesce(p_safe_details, '{}'::jsonb),
    coalesce(p_evidence, '{}'::jsonb),
    v_severity,
    nullif(p_event_name, ''),
    nullif(p_request_id, ''),
    nullif(p_attempt_id, ''),
    nullif(p_agent, ''),
    nullif(p_provider, ''),
    nullif(p_model, ''),
    p_duration_ms,
    nullif(p_error_code, ''),
    v_metadata
  );

  return jsonb_build_object(
    'status', 'inserted',
    'inserted', true,
    'sequence', v_sequence,
    'id', v_id
  );
end;
$$;

revoke all on function public.append_generation_runtime_event(
  uuid, uuid, text, integer, text, text, text, text, text, text, text,
  timestamptz, text, text, text, jsonb, jsonb, jsonb,
  text, text, text, text, text, integer, text, jsonb, uuid, timestamptz, integer
) from public, anon, authenticated;

grant execute on function public.append_generation_runtime_event(
  uuid, uuid, text, integer, text, text, text, text, text, text, text,
  timestamptz, text, text, text, jsonb, jsonb, jsonb,
  text, text, text, text, text, integer, text, jsonb, uuid, timestamptz, integer
) to service_role;

comment on function public.append_generation_runtime_event(
  uuid, uuid, text, integer, text, text, text, text, text, text, text,
  timestamptz, text, text, text, jsonb, jsonb, jsonb,
  text, text, text, text, text, integer, text, jsonb, uuid, timestamptz, integer
) is
  'Service-role-only, lease-fenced enriched activity append. Same sequence/fencing invariants as migration 89; persists console dimensions only. Observability must never change a run outcome.';

-- ── 5. Capability marker ────────────────────────────────────────────────────

create or replace function public.runtime_console_schema_version()
returns integer
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select 97;
$$;

revoke all on function public.runtime_console_schema_version() from public, anon;
grant execute on function public.runtime_console_schema_version()
  to authenticated, service_role;

comment on function public.runtime_console_schema_version() is
  'Capability marker for the Runtime Console migration. A missing function means migration 97 is not applied; the console reports that instead of degrading silently.';

commit;
