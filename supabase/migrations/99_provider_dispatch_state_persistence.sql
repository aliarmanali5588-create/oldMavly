-- ═══ 99 — PROVIDER DISPATCH-STATE PERSISTENCE ═══════════════════════════════
--
-- WHY THIS EXISTS
--
-- Migration 86's `record_openrouter_request_usage` hardcoded
-- `metadata.dispatchState` to the literal 'completed' in BOTH its insert and its
-- update path. That literal was never a dispatch state. It is migration 32's
-- LIFECYCLE value, written by `complete_ai_provider_attempt` when a dispatched
-- call's result has been recorded. Reusing it here had three consequences:
--
--   1. A dispatched-but-timed-out call was stored as `completed`, so a call that
--      returned no result at all was indistinguishable from a finished one.
--   2. A request that never left Mavly could not be told apart from one that did.
--   3. ⚠️ IT DISARMED MIGRATION 32'S IDEMPOTENCY GUARD. `complete_ai_provider_attempt`
--      refuses to write unless `metadata ->> 'dispatchState' = 'dispatching'`.
--      `run-agent.ts` calls begin → persistProviderRequestUsage → complete, so the
--      literal 'completed' written by the persist step made every later complete
--      call return `{"status":"existing"}` without writing. The reported cost,
--      tokens and reconciliation status from that path were silently dropped.
--      This migration restores that guard; it does not change the guard.
--
-- The application already knows the answer. `ProviderRequestDispatchState` is
-- `dispatched` | `not_dispatched` | `unknown`, set by the two construction sites
-- in `agent.ts` that can actually prove it, and `ProviderUsageState` records what
-- the provider evidence says about usage. This migration carries both to the row.
--
-- WHAT IT DOES
--
--   · Replaces exactly ONE function: `record_openrouter_request_usage`.
--   · Appends two optional parameters, `p_dispatch_state` and `p_usage_state`, so
--     every existing positional argument keeps its position and any caller that
--     does not send them behaves exactly as before.
--   · Stores the caller's dispatch state instead of the literal 'completed'.
--   · Keeps `usageState` as a SEPARATE key. Dispatch state says whether the
--     request was sent; usage state says whether evidence came back. A call can
--     be `dispatched` + `usage_unknown`; conflating the two is what this fixes.
--
-- WHAT IT DOES NOT DO
--
--   · No change to migration 86. It is already applied and stays immutable; the
--     function is superseded here, exactly as migration 89 superseded its own
--     earlier signature.
--   · No change to token accounting, provider cost, `cost_source`,
--     `reconciliation_status` or the `uncertain` semantics. Reported usage is
--     still never overwritten by an estimate and missing usage is still never
--     written as zero.
--   · No change to `begin_ai_provider_attempt` or `complete_ai_provider_attempt`.
--   · No table, column, constraint, index or policy change. No row is rewritten.
--     Existing rows keep the value they already carry.
--   · No change to generation, retries, provider selection, the worker, queue,
--     leases, checkpoints, cancellation, resume or credit settlement.
--
-- BACKWARD COMPATIBILITY
--
-- Both new parameters default to NULL. NULL means "the caller did not say", and
-- it is stored as NULL — never as 'completed', never as 'dispatched'. On an
-- update, an omitted state keeps whatever the row already recorded, so a repeat
-- callback can never clear evidence it did not carry. A caller that sends an
-- unrecognised `p_dispatch_state` is refused with 22023 rather than guessed at;
-- an unrecognised `p_usage_state` is dropped, because it is advisory telemetry
-- and must never cost the usage row.
--
-- ⚠️ EXISTING ROWS ARE NOT BACKFILLED. A historical 'completed' cannot be told
-- apart from a genuine lifecycle 'completed', so rewriting it would invent
-- evidence. The application already reads an absent dispatch state as `unknown`.
--
-- Apply after migration 98. It must not be applied to production by an agent.

-- ── 1. Retire the superseded signature ───────────────────────────────────────
--
-- Postgres cannot add a parameter through CREATE OR REPLACE (42P13), so the
-- 32-argument function is dropped first. Only the service-role path this
-- migration re-grants below can call it, and the replacement is created in the
-- same transaction, so no caller observes a gap.
drop function if exists public.record_openrouter_request_usage(
  uuid, uuid, text, uuid, text, text, text, text, text, text, text,
  integer, integer, integer, integer, integer, text,
  bigint, bigint, bigint, bigint, bigint, bigint,
  numeric, text, text, text, timestamptz, timestamptz, integer, integer, boolean
);

-- ── 2. The corrected upsert ──────────────────────────────────────────────────

create or replace function public.record_openrouter_request_usage(
  p_attempt_id uuid,
  p_user_id uuid,
  p_project_id text,
  p_run_id uuid,
  p_requested_model text,
  p_model text,
  p_response_id text,
  p_generation_id text,
  p_provider_request_id text,
  p_upstream_provider text,
  p_stage text,
  p_batch_index integer,
  p_attempt_index integer,
  p_phase_attempt integer,
  p_max_tokens integer,
  p_status integer,
  p_finish_reason text,
  p_prompt_tokens bigint,
  p_completion_tokens bigint,
  p_total_tokens bigint,
  p_reasoning_tokens bigint,
  p_cached_read_tokens bigint,
  p_cached_write_tokens bigint,
  p_actual_cost_usd numeric,
  p_error_code text,
  p_error_class text,
  p_retry_reason text,
  p_started_at timestamptz,
  p_ended_at timestamptz,
  p_latency_ms integer,
  p_retry_after_ms integer,
  p_uncertain boolean,
  p_dispatch_state text default null,
  p_usage_state text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_key text := 'provider:' || p_attempt_id::text;
  v_existing public.ai_usage_attempts;
  v_cost numeric;
  v_dispatch_state text;
  v_usage_state text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  if p_attempt_id is null or p_user_id is null
     or nullif(btrim(coalesce(p_project_id, '')), '') is null or p_run_id is null then
    raise exception 'INVALID' using errcode = '22023';
  end if;

  if not exists (
    select 1 from public.projects p
    where p.project_id = p_project_id and p.user_id = p_user_id
  ) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  if not exists (
    select 1 from public.project_runs r
    where r.id = p_run_id and r.project_id = p_project_id
  ) then
    raise exception 'INVALID_RUN' using errcode = '22023';
  end if;

  if p_stage is not null and p_stage not in ('manifest', 'batch', 'repair') then
    raise exception 'INVALID_STAGE' using errcode = '22023';
  end if;
  if p_started_at is not null and p_ended_at is not null and p_ended_at < p_started_at then
    raise exception 'INVALID_TIMING' using errcode = '22023';
  end if;

  -- ⚠️ THE DISPATCH STATE IS THE CALLER'S EVIDENCE, NOT A DERIVED VALUE. It is
  -- validated against the application's own vocabulary and never coerced: no
  -- default, no `completed`, no inference from a status or a token count.
  v_dispatch_state := nullif(btrim(coalesce(p_dispatch_state, '')), '');
  if v_dispatch_state is not null
     and v_dispatch_state not in ('dispatched', 'not_dispatched', 'unknown') then
    raise exception 'INVALID_DISPATCH_STATE' using errcode = '22023';
  end if;

  -- `usageState` is advisory telemetry: an unrecognised value is dropped rather
  -- than raised, so a vocabulary slip can never cost the usage row itself.
  v_usage_state := nullif(btrim(coalesce(p_usage_state, '')), '');
  if v_usage_state is not null
     and v_usage_state not in (
       'not_dispatched', 'usage_reported', 'usage_unknown', 'failed_without_usage'
     ) then
    v_usage_state := null;
  end if;

  v_cost := case
    when p_actual_cost_usd is not null and p_actual_cost_usd >= 0
      then round(p_actual_cost_usd, 9)
    else null
  end;

  select * into v_existing from public.ai_usage_attempts a where a.attempt_key = v_key;
  if found and (
     v_existing.run_id is distinct from p_run_id
     or v_existing.user_id is distinct from p_user_id
     or v_existing.project_id is distinct from p_project_id
  ) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  insert into public.ai_usage_attempts as a (
    attempt_key, user_id, project_id, run_id, workflow_id,
    role, task_key, attempt_index, provider, model, requested_model,
    provider_request_id, prompt_tokens, completion_tokens, cached_read_tokens,
    cached_write_tokens, reasoning_tokens, total_tokens,
    usage_source, actual_cost_usd, cost_source, reconciliation_status, uncertain,
    metadata, response_id, generation_id, upstream_provider, stage, batch_index,
    phase_attempt, max_tokens, started_at, ended_at, latency_ms, error_class
  )
  values (
    v_key, p_user_id, p_project_id, p_run_id, null,
    'engineering', 'generation:' || coalesce(p_stage, 'unknown'),
    greatest(1, coalesce(p_attempt_index, 1)), 'openrouter',
    left(coalesce(p_model, p_requested_model, 'unknown'), 200),
    left(nullif(btrim(coalesce(p_requested_model, '')), ''), 200),
    left(nullif(btrim(coalesce(p_provider_request_id, '')), ''), 200),
    p_prompt_tokens, p_completion_tokens, p_cached_read_tokens,
    p_cached_write_tokens, p_reasoning_tokens, p_total_tokens,
    'unavailable', v_cost, case when v_cost is not null then 'provider_reported' else 'unavailable' end,
    case when v_cost is not null then 'reconciled' when coalesce(p_uncertain, false) then 'uncertain' else 'unreconciled' end,
    coalesce(p_uncertain, false),
    jsonb_build_object(
      'providerAttemptId', p_attempt_id,
      'phase', p_stage,
      -- ⚠️ WAS THE LITERAL 'completed'. `completed` is migration 32's LIFECYCLE
      -- value, written by `complete_ai_provider_attempt`; using it here made a
      -- dispatched-but-timed-out call indistinguishable from a finished one and
      -- silently disarmed migration 32's `= 'dispatching'` idempotency guard.
      'dispatchState', v_dispatch_state,
      'usageState', v_usage_state,
      'responseId', left(nullif(btrim(coalesce(p_response_id, '')), ''), 200),
      'generationId', left(nullif(btrim(coalesce(p_generation_id, '')), ''), 200),
      'status', p_status,
      'finishReason', left(nullif(btrim(coalesce(p_finish_reason, '')), ''), 100),
      'errorCode', left(nullif(btrim(coalesce(p_error_code, '')), ''), 100),
      'errorClass', p_error_class,
      'retryReason', left(nullif(btrim(coalesce(p_retry_reason, '')), ''), 200),
      'retryAfterMs', p_retry_after_ms
    ),
    left(nullif(btrim(coalesce(p_response_id, '')), ''), 200),
    left(nullif(btrim(coalesce(p_generation_id, '')), ''), 200),
    left(nullif(btrim(coalesce(p_upstream_provider, '')), ''), 200),
    p_stage, p_batch_index, p_phase_attempt, p_max_tokens,
    p_started_at, p_ended_at, p_latency_ms, p_error_class
  )
  on conflict (attempt_key) do update
  set model = coalesce(a.model, excluded.model),
      requested_model = coalesce(excluded.requested_model, a.requested_model),
      provider_request_id = coalesce(excluded.provider_request_id, a.provider_request_id),
      prompt_tokens = coalesce(excluded.prompt_tokens, a.prompt_tokens),
      completion_tokens = coalesce(excluded.completion_tokens, a.completion_tokens),
      cached_read_tokens = coalesce(excluded.cached_read_tokens, a.cached_read_tokens),
      cached_write_tokens = coalesce(excluded.cached_write_tokens, a.cached_write_tokens),
      reasoning_tokens = coalesce(excluded.reasoning_tokens, a.reasoning_tokens),
      total_tokens = coalesce(excluded.total_tokens, a.total_tokens),
      usage_source = case
        when coalesce(excluded.prompt_tokens, a.prompt_tokens, excluded.completion_tokens,
                      a.completion_tokens, excluded.total_tokens, a.total_tokens) is not null
          then 'provider'
        else a.usage_source
      end,
      actual_cost_usd = coalesce(excluded.actual_cost_usd, a.actual_cost_usd),
      cost_source = case
        when coalesce(excluded.actual_cost_usd, a.actual_cost_usd) is not null
          then 'provider_reported'
        else a.cost_source
      end,
      reconciliation_status = case
        when coalesce(excluded.actual_cost_usd, a.actual_cost_usd) is not null then 'reconciled'
        when coalesce(excluded.uncertain, a.uncertain, false) then 'uncertain'
        when coalesce(excluded.prompt_tokens, a.prompt_tokens, excluded.completion_tokens,
                      a.completion_tokens, excluded.total_tokens, a.total_tokens) is not null
          then 'unreconciled'
        else a.reconciliation_status
      end,
      -- A later known cost clears uncertainty; absent evidence never does.
      uncertain = case
        when excluded.actual_cost_usd is not null then false
        else coalesce(a.uncertain, false) or coalesce(excluded.uncertain, false)
      end,
      metadata = a.metadata || jsonb_build_object(
        'providerAttemptId', p_attempt_id,
        'phase', case when p_stage is not null then to_jsonb(p_stage) else a.metadata -> 'phase' end,
        -- ⚠️ THE LIFECYCLE VALUE IS NO LONGER OVERWRITTEN BY A LITERAL. A repeat
        -- callback that omits the state keeps what the row already recorded.
        'dispatchState', coalesce(to_jsonb(v_dispatch_state), a.metadata -> 'dispatchState'),
        'usageState', coalesce(to_jsonb(v_usage_state), a.metadata -> 'usageState'),
        'responseId', case
          when nullif(btrim(coalesce(p_response_id, '')), '') is not null
            then to_jsonb(left(btrim(p_response_id), 200))
          else a.metadata -> 'responseId'
        end,
        'generationId', case
          when nullif(btrim(coalesce(p_generation_id, '')), '') is not null
            then to_jsonb(left(btrim(p_generation_id), 200))
          else a.metadata -> 'generationId'
        end,
        'status', case when p_status is not null then to_jsonb(p_status) else a.metadata -> 'status' end,
        'finishReason', case
          when nullif(btrim(coalesce(p_finish_reason, '')), '') is not null
            then to_jsonb(left(btrim(p_finish_reason), 100))
          else a.metadata -> 'finishReason'
        end,
        'errorCode', case
          when nullif(btrim(coalesce(p_error_code, '')), '') is not null
            then to_jsonb(left(btrim(p_error_code), 100))
          else a.metadata -> 'errorCode'
        end,
        'errorClass', case when p_error_class is not null then to_jsonb(p_error_class) else a.metadata -> 'errorClass' end,
        'retryReason', case
          when nullif(btrim(coalesce(p_retry_reason, '')), '') is not null
            then to_jsonb(left(btrim(p_retry_reason), 200))
          else a.metadata -> 'retryReason'
        end,
        'retryAfterMs', case when p_retry_after_ms is not null then to_jsonb(p_retry_after_ms) else a.metadata -> 'retryAfterMs' end
      ),
      response_id = coalesce(excluded.response_id, a.response_id),
      generation_id = coalesce(excluded.generation_id, a.generation_id),
      upstream_provider = coalesce(excluded.upstream_provider, a.upstream_provider),
      stage = coalesce(excluded.stage, a.stage),
      batch_index = coalesce(excluded.batch_index, a.batch_index),
      phase_attempt = coalesce(excluded.phase_attempt, a.phase_attempt),
      max_tokens = coalesce(excluded.max_tokens, a.max_tokens),
      started_at = coalesce(excluded.started_at, a.started_at),
      ended_at = coalesce(excluded.ended_at, a.ended_at),
      latency_ms = coalesce(excluded.latency_ms, a.latency_ms),
      error_class = coalesce(excluded.error_class, a.error_class);

  return jsonb_build_object(
    'status', case when v_existing.id is null then 'recorded' else 'updated' end,
    'attemptId', p_attempt_id,
    -- Report the persisted truth: a repeated call with no cost must not make a
    -- previously known cost look unknown.
    'costKnown', coalesce(v_existing.actual_cost_usd, v_cost) is not null,
    -- The persisted truth, not the request: a repeat callback that omitted the
    -- state must not make the caller believe it was cleared.
    'dispatchState', coalesce(v_dispatch_state, v_existing.metadata ->> 'dispatchState'),
    'usageState', coalesce(v_usage_state, v_existing.metadata ->> 'usageState')
  );
end;
$$;

-- ── 3. Grants, ownership and security properties ─────────────────────────────
--
-- Identical to migration 86: service-role only, no PUBLIC/anon/authenticated
-- execute. The function stays SECURITY DEFINER with `set search_path = public,
-- pg_temp`, and keeps its own in-body re-check of the caller's project and run
-- ownership. Nothing here widens access.

revoke all on function public.record_openrouter_request_usage(
  uuid, uuid, text, uuid, text, text, text, text, text, text, text,
  integer, integer, integer, integer, integer, text,
  bigint, bigint, bigint, bigint, bigint, bigint,
  numeric, text, text, text, timestamptz, timestamptz, integer, integer, boolean,
  text, text
) from public, anon, authenticated;
grant execute on function public.record_openrouter_request_usage(
  uuid, uuid, text, uuid, text, text, text, text, text, text, text,
  integer, integer, integer, integer, integer, text,
  bigint, bigint, bigint, bigint, bigint, bigint,
  numeric, text, text, text, timestamptz, timestamptz, integer, integer, boolean,
  text, text
) to service_role;

comment on function public.record_openrouter_request_usage(
  uuid, uuid, text, uuid, text, text, text, text, text, text, text,
  integer, integer, integer, integer, integer, text,
  bigint, bigint, bigint, bigint, bigint, bigint,
  numeric, text, text, text, timestamptz, timestamptz, integer, integer, boolean,
  text, text
) is
  'Service-role-only, owner-checked upsert of one Mavly outbound OpenRouter call. Records observed generation/provider/request ids, stage/batch/retry context, timing and provider-reported tokens/cost without inventing an unknown value or an upstream attempt count. Migration 99 stores the caller-supplied dispatch state (dispatched | not_dispatched | unknown) and usage state instead of the literal ''completed'', which is migration 32''s lifecycle value and is written only by complete_ai_provider_attempt.';
