-- ═══ AGENT ACTIVITY: DURABLE, FENCED SEQUENCE ALLOCATION ═════════════════════
--
-- Forward-only hardening for migration 80. Migration 80 is historical and is
-- NOT rewritten: an already-applied journal keeps its rows, indexes, grants,
-- owner-derived read RLS and Realtime publication unchanged.
--
-- Why this migration exists:
--   · The old emitter allocated `sequence` from an in-process Map. A worker
--     restart, a resume on another process, or a lease-recovery retry could
--     restart at 1 and collide with persisted `<run_id>:<sequence>` ids.
--   · The old write path upserted with `ignoreDuplicates` and reported
--     `{ inserted: true }` for a row that was actually ignored, so a duplicate
--     delivery looked like a fresh success.
--
-- What this migration adds:
--   · `append_agent_activity_event`, one SECURITY DEFINER, service-role-only
--     RPC that locks the run row, derives the next sequence from the journal,
--     inserts the event in the SAME transaction, and returns a truthful
--     `inserted` / `duplicate` outcome.
--   · The run's fencing token is checked in SQL. A stale worker cannot publish
--     any activity, including a terminal success, after its lease was lost.
--   · The lease's expiry is checked in SQL, matching `persist_generation_batch`.
--     A run that was recovered after lease expiry cannot publish late activity.
--   · The RPC is explicit about duplicates: an exact replay of an already
--     persisted event returns `duplicate` and never creates a second row.
--
-- Additive and non-destructive: no column, table, policy, grant or publication
-- from migration 80 is changed. No provider, queue, credit or lease state is
-- touched. This migration is NOT applied by an agent; the human operator applies
-- it before deploying the matching application version.

-- ── 1. Durable sequence allocation + insert + fencing ────────────────────────

-- Postgres cannot rename an input parameter through CREATE OR REPLACE (42P13).
-- An earlier draft of THIS migration was already applied in some environments
-- with a different name for the last (integer) parameter, so the
-- type-identical function is dropped first. The signature is unchanged, no
-- table row is touched, and the only writer is the service-role path that this
-- migration re-grants below.
drop function if exists public.append_agent_activity_event(
  uuid, uuid, text, integer, text, text, text, text, text,
  timestamptz, text, text, text, jsonb, jsonb, jsonb,
  uuid, timestamptz, integer
);

create or replace function public.append_agent_activity_event(
  p_run_id uuid,
  p_conversation_id uuid,
  p_project_id text,
  p_sequence integer,
  p_step_id text,
  p_parent_step_id text,
  p_event_type text,
  p_stage text,
  p_status text,
  p_occurred_at timestamptz,
  p_locale text,
  p_target text,
  p_message_key text,
  p_message_params jsonb,
  p_safe_details jsonb,
  p_evidence jsonb,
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
begin
  -- Only the trusted server path may call this. No direct INSERT grant exists
  -- for an owner, and RLS still governs every owner-facing SELECT.
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  -- Lock the run for the whole allocate+insert transaction. Two workers that
  -- resume the same run cannot observe or allocate the same next sequence.
  select * into v_run
  from public.project_runs
  where id = p_run_id
  for update;

  if not found then
    raise exception 'RUN_NOT_FOUND' using errcode = 'P0002';
  end if;
  -- Lease fencing: a stale worker whose lease was recovered or superseded
  -- cannot publish a misleading event, least of all a terminal success.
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

  -- A finished run is immutable. The terminal event is written before the
  -- terminal run row, so an exact replay after completion is still safe.
  v_id := p_run_id::text || ':' || p_sequence::text;

  -- Exact duplicate delivery: the same deterministic id and the same payload
  -- is an acknowledged replay, not a new event and not a new sequence.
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

  -- No new event may be appended after the run reached a durable terminal state.
  if v_run.finished_at is not null then
    raise exception 'RUN_FINISHED' using errcode = 'P0001';
  end if;

  -- The database is the sequence authority. MAX over the journal is read
  -- under the run row lock, so a restart or a second worker cannot reset it.
  select coalesce(max(sequence), 0) + 1 into v_sequence
  from public.agent_activity_events
  where run_id = p_run_id;

  if p_sequence <> v_sequence then
    raise exception 'SEQUENCE_STALE' using errcode = 'P0001';
  end if;

  insert into public.agent_activity_events (
    id, schema_version, run_id, conversation_id, project_id, sequence,
    step_id, parent_step_id, event_type, stage, status, occurred_at,
    locale, target, message_key, message_params, safe_details, evidence
  ) values (
    v_id, 1, p_run_id, p_conversation_id, p_project_id, v_sequence,
    p_step_id, p_parent_step_id, p_event_type, p_stage, p_status, p_occurred_at,
    p_locale, p_target, p_message_key,
    coalesce(p_message_params, '{}'::jsonb),
    coalesce(p_safe_details, '{}'::jsonb),
    coalesce(p_evidence, '{}'::jsonb)
  );

  return jsonb_build_object(
    'status', 'inserted',
    'inserted', true,
    'sequence', v_sequence,
    'id', v_id
  );
end;
$$;

revoke all on function public.append_agent_activity_event(
  uuid, uuid, text, integer, text, text, text, text, text,
  timestamptz, text, text, text, jsonb, jsonb, jsonb,
  uuid, timestamptz, integer
) from public, anon, authenticated;

grant execute on function public.append_agent_activity_event(
  uuid, uuid, text, integer, text, text, text, text, text,
  timestamptz, text, text, text, jsonb, jsonb, jsonb,
  uuid, timestamptz, integer
) to service_role;

comment on function public.append_agent_activity_event(
  uuid, uuid, text, integer, text, text, text, text, text,
  timestamptz, text, text, text, jsonb, jsonb, jsonb,
  uuid, timestamptz, integer
) is
  'Service-role only. Locks the run, fences its lease, allocates the next sequence from the durable journal and inserts one event atomically. Exact replays return duplicate; a stale sequence or lease is refused.';

-- ── 2. Capability marker ─────────────────────────────────────────────────────

create or replace function public.agent_activity_schema_version()
returns integer
language sql
stable
as $$
  select 89;
$$;

revoke all on function public.agent_activity_schema_version() from public, anon;
grant execute on function public.agent_activity_schema_version() to authenticated, service_role;

comment on function public.agent_activity_schema_version() is
  'Capability marker for the durable, lease-fenced agent activity sequence. Returns 89 when migration 89 is applied.';
