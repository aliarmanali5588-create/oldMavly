-- ═══ 86 — CANONICAL MODEL + PER-REQUEST USAGE ════════════════════════════════
--
-- WHY THIS EXISTS
--
-- Migration 69 pinned the exact-model verification gate to
-- `deepseek/deepseek-v4.1-flash-1017`. The active engineering model is now the
-- undated canonical OpenRouter id `deepseek/deepseek-v4.1-flash`. Migration 69 is
-- historical and forward-only: it is never edited or re-run. This migration
-- replaces only the constraint and the two literals in its two RPCs.
--
-- Separately, one OpenRouter request could be followed in logs but not fully in
-- durable storage. `ai_usage_attempts` already has one row per provider attempt,
-- but it did not record OpenRouter's response/generation id, the transport
-- request id, the upstream provider OpenRouter routed to, the request's
-- `max_tokens`, the batch/stage context or the request's own start/end/latency.
-- Those values are known to the trusted server at call time and were being
-- dropped before persistence. OpenRouter exposes one documented `gen-…` id for
-- both the response and generation record; Mavly copies that observed value
-- into both columns and never synthesizes a second id.
--
-- WHAT THIS ADDS
--
--   · additive columns on the existing `ai_usage_attempts` table — no second
--     telemetry table and no duplicate source of truth;
--   · one service-role-only upsert RPC, keyed by the provider attempt UUID that
--     is created before the outbound call. It re-checks run/project ownership,
--     never accepts a browser identity, and leaves existing non-null values in
--     place when a later or repeated write has no evidence for them;
--   · an admin projection of the new per-request fields, without changing the
--     run-level cost rule: `project_runs.reported_cost_usd`/`cost_known` remain
--     the only authoritative run total;
--   · a capability marker, so a missing migration is reported, not faked.
--
-- WHAT IT DOES NOT DO
--
--   · No credit, reservation, ledger, payment or pricing value is touched.
--   · No historical row is backfilled; absent values stay NULL, never zero.
--   · No upstream provider attempt count is invented. One row is one Mavly
--     outbound call; `response_id` and `generation_id` are OpenRouter's own
--     response/generation records and `upstream_provider` is what OpenRouter
--     reports it routed to, when present.
--   · No model or provider is added. OpenRouter remains the only text boundary.
--
-- Apply after 85. Additive and non-destructive apart from replacing the stale
-- verification constraint required by the canonical model.

begin;

-- ── 1. Canonical engineering model gate ─────────────────────────────────────

alter table public.engineering_model_verification
  drop constraint if exists engineering_model_verification_model_id_check;

-- A 90-second verification row written for the dated model cannot satisfy the
-- canonical constraint. Clear it and let the worker write fresh evidence.
delete from public.engineering_model_verification
  where model_id is distinct from 'deepseek/deepseek-v4.1-flash';

alter table public.engineering_model_verification
  add constraint engineering_model_verification_model_id_check
  check (model_id = 'deepseek/deepseek-v4.1-flash');

create or replace function public.record_engineering_model_verification(
  p_model_id text,
  p_runtime_id text,
  p_credential_fingerprint text,
  p_status text
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_checked_at timestamptz := now();
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'SERVICE_ROLE_REQUIRED' using errcode = '42501';
  end if;
  if p_model_id is distinct from 'deepseek/deepseek-v4.1-flash' then
    raise exception 'UNSUPPORTED_MODEL' using errcode = '22023';
  end if;
  if p_runtime_id is null or p_runtime_id !~ '^railway:[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}$' then
    raise exception 'INVALID_RUNTIME_ID' using errcode = '22023';
  end if;
  if p_credential_fingerprint is not null and p_credential_fingerprint !~ '^[0-9a-f]{64}$' then
    raise exception 'INVALID_CREDENTIAL_FINGERPRINT' using errcode = '22023';
  end if;
  if p_status not in (
    'available', 'unavailable', 'unauthorized', 'rate_limited',
    'provider_error', 'unreachable', 'not_configured', 'malformed'
  ) then
    raise exception 'INVALID_PROVIDER_STATUS' using errcode = '22023';
  end if;
  if p_status = 'available' and p_credential_fingerprint is null then
    raise exception 'CREDENTIAL_REQUIRED_FOR_VERIFICATION' using errcode = '22023';
  end if;

  insert into public.engineering_model_verification (
    singleton, model_id, runtime_id, credential_fingerprint,
    provider_status, checked_at, expires_at, updated_at
  )
  values (
    true, p_model_id, p_runtime_id, p_credential_fingerprint,
    p_status, v_checked_at, v_checked_at + interval '90 seconds', v_checked_at
  )
  on conflict (singleton) do update
  set model_id = excluded.model_id,
      runtime_id = excluded.runtime_id,
      credential_fingerprint = excluded.credential_fingerprint,
      provider_status = excluded.provider_status,
      checked_at = excluded.checked_at,
      expires_at = excluded.expires_at,
      updated_at = excluded.updated_at;
end;
$$;

revoke all on function public.record_engineering_model_verification(text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.record_engineering_model_verification(text, text, text, text)
  to service_role;

create or replace function public.engineering_model_verification_status()
returns table (
  model_id text,
  status text,
  verified boolean,
  runtime text,
  checked_at timestamptz,
  expires_at timestamptz
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select
    'deepseek/deepseek-v4.1-flash'::text,
    coalesce(v.provider_status, 'not_checked')::text,
    coalesce(
      v.provider_status = 'available'
      and v.credential_fingerprint is not null
      and v.checked_at > now() - interval '90 seconds'
      and v.expires_at > now(),
      false
    ),
    case when v.runtime_id like 'railway:%' then 'railway'::text else null::text end,
    v.checked_at,
    v.expires_at
  from (select true as singleton) as one
  left join public.engineering_model_verification as v using (singleton);
$$;

revoke all on function public.engineering_model_verification_status() from public, anon;
grant execute on function public.engineering_model_verification_status()
  to authenticated, service_role;

create or replace function public.engineering_model_verification_schema_version()
returns integer
language sql
immutable
security definer
set search_path = public, pg_temp
as $$
  select 86;
$$;

revoke all on function public.engineering_model_verification_schema_version() from public, anon;
grant execute on function public.engineering_model_verification_schema_version()
  to authenticated, service_role;

-- ── 2. Additive per-request reporting columns ───────────────────────────────

alter table public.ai_usage_attempts
  add column if not exists response_id text,
  add column if not exists generation_id text,
  add column if not exists upstream_provider text,
  add column if not exists stage text,
  add column if not exists batch_index integer,
  add column if not exists phase_attempt integer,
  add column if not exists max_tokens integer,
  add column if not exists started_at timestamptz,
  add column if not exists ended_at timestamptz,
  add column if not exists latency_ms integer,
  add column if not exists error_class text;

alter table public.ai_usage_attempts
  drop constraint if exists ai_usage_attempts_request_identity_check;
alter table public.ai_usage_attempts
  add constraint ai_usage_attempts_request_identity_check check (
    (response_id is null or char_length(response_id) between 1 and 200)
    and (generation_id is null or char_length(generation_id) between 1 and 200)
    and (upstream_provider is null or char_length(upstream_provider) between 1 and 200)
    and (stage is null or stage in ('manifest', 'batch', 'repair'))
    and (batch_index is null or batch_index >= 0)
    and (phase_attempt is null or phase_attempt > 0)
    and (max_tokens is null or max_tokens > 0)
    and (latency_ms is null or latency_ms >= 0)
  );

alter table public.ai_usage_attempts
  drop constraint if exists ai_usage_attempts_request_time_check;
alter table public.ai_usage_attempts
  add constraint ai_usage_attempts_request_time_check check (
    started_at is null or ended_at is null or ended_at >= started_at
  );

alter table public.ai_usage_attempts
  drop constraint if exists ai_usage_attempts_error_class_check;
alter table public.ai_usage_attempts
  add constraint ai_usage_attempts_error_class_check check (
    error_class is null or error_class in (
      'provider_timeout_idle', 'provider_timeout_absolute', 'provider_cancelled',
      'worker_deadline', 'output_limit', 'malformed_response',
      'provider_connection', 'provider_error', 'rate_limited', 'unknown'
    )
  );

create index if not exists ai_usage_attempts_generation_id_idx
  on public.ai_usage_attempts (generation_id)
  where generation_id is not null;

create index if not exists ai_usage_attempts_response_id_idx
  on public.ai_usage_attempts (response_id)
  where response_id is not null;

comment on column public.ai_usage_attempts.response_id is
  'OpenRouter response id for this outbound call. NULL when the provider did not report one; never synthesized.';
comment on column public.ai_usage_attempts.generation_id is
  'OpenRouter generation record id for this outbound call. OpenRouter exposes the same documented gen-… id as response_id; Mavly copies it verbatim and keeps it distinct from the transport provider_request_id. NULL when absent, never synthesized.';
comment on column public.ai_usage_attempts.upstream_provider is
  'The upstream provider OpenRouter reports it routed to, when present. Distinct from public.ai_usage_attempts.provider, which is always the platform boundary openrouter.';
comment on column public.ai_usage_attempts.stage is
  'Generation phase for this call: manifest, batch or repair.';
comment on column public.ai_usage_attempts.batch_index is
  'Checkpoint batch index this call belongs to, when applicable. No FK: an attempt is recorded before its checkpoint exists.';
comment on column public.ai_usage_attempts.phase_attempt is
  'Mavly retry number within this phase. The global Mavly call count remains attempt_index; no upstream attempt count is invented.';
comment on column public.ai_usage_attempts.max_tokens is
  'Locally requested output ceiling sent to OpenRouter. A response never supplies this.';
comment on column public.ai_usage_attempts.latency_ms is
  'Measured duration of this Mavly outbound call. Distinct from the run duration.';

-- ── 3. Service-role-only per-request upsert ─────────────────────────────────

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
  p_uncertain boolean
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
      'dispatchState', 'completed',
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
        'dispatchState', 'completed',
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
    'costKnown', coalesce(v_existing.actual_cost_usd, v_cost) is not null
  );
end;
$$;

revoke all on function public.record_openrouter_request_usage(uuid, uuid, text, uuid, text, text, text, text, text, text, text, integer, integer, integer, integer, integer, text, bigint, bigint, bigint, bigint, bigint, bigint, numeric, text, text, text, timestamptz, timestamptz, integer, integer, boolean)
  from public, anon, authenticated;
grant execute on function public.record_openrouter_request_usage(uuid, uuid, text, uuid, text, text, text, text, text, text, text, integer, integer, integer, integer, integer, text, bigint, bigint, bigint, bigint, bigint, bigint, numeric, text, text, text, timestamptz, timestamptz, integer, integer, boolean)
  to service_role;

comment on function public.record_openrouter_request_usage(uuid, uuid, text, uuid, text, text, text, text, text, text, text, integer, integer, integer, integer, integer, text, bigint, bigint, bigint, bigint, bigint, bigint, numeric, text, text, text, timestamptz, timestamptz, integer, integer, boolean) is
  'Service-role-only, owner-checked upsert of one Mavly outbound OpenRouter call. Records observed generation/provider/request ids, stage/batch/retry context, timing and provider-reported tokens/cost without inventing an unknown value or an upstream attempt count.';

-- ── 4. Admin projection ─────────────────────────────────────────────────────

create or replace function public.admin_ai_usage(
  p_period text default '30d',
  p_model text default null,
  p_limit integer default 50,
  p_offset integer default 0
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_now timestamptz;
  v_start timestamptz;
  v_model text := nullif(btrim(coalesce(p_model, '')), '');
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 100);
  v_offset integer := greatest(coalesce(p_offset, 0), 0);
  v_summary jsonb;
  v_models jsonb;
  v_total bigint;
  v_attempts jsonb;
begin
  if not public.current_user_is_admin() then
    raise exception 'admin_ai_usage: not authorized' using errcode = '42501';
  end if;

  select w.start_at, w.end_at
    into v_start, v_now
    from public.admin_reporting_window(p_period, now()) w;

  with runs as (
    select
      r.id,
      r.stage,
      coalesce(nullif(r.model_used, ''), nullif(r.model, ''), 'unknown') as model,
      coalesce(r.total_tokens, 0)::bigint as tokens,
      coalesce(r.prompt_tokens, 0)::bigint as prompt_tokens,
      coalesce(r.completion_tokens, 0)::bigint as completion_tokens,
      r.reported_cost_usd,
      r.cost_known,
      r.started_at,
      r.finished_at,
      case
        when r.finished_at is not null and r.started_at is not null
          then extract(epoch from (r.finished_at - r.started_at))
        else null
      end as duration_seconds
    from public.project_runs r
   where r.started_at >= v_start and r.started_at < v_now
  )
  select jsonb_build_object(
    'requests', count(*),
    'completed', count(*) filter (where stage = 'completed'),
    'failed', count(*) filter (where stage in ('failed', 'interrupted')),
    'cancelled', count(*) filter (where stage = 'cancelled'),
    'active', count(*) filter (
      where stage in ('queued', 'validating', 'generating', 'retrying', 'retry_wait')
    ),
    'tokens', coalesce(sum(tokens), 0),
    'promptTokens', coalesce(sum(prompt_tokens), 0),
    'completionTokens', coalesce(sum(completion_tokens), 0),
    'costUsd', coalesce(sum(reported_cost_usd) filter (where cost_known), 0),
    'costKnownRuns', count(*) filter (where cost_known),
    'costUnknownRuns', count(*) filter (where not cost_known),
    'durationP50', percentile_cont(0.5) within group (order by duration_seconds),
    'durationP95', percentile_cont(0.95) within group (order by duration_seconds)
  )
  into v_summary
  from runs;

  with runs as (
    select
      coalesce(nullif(r.model_used, ''), nullif(r.model, ''), 'unknown') as model,
      r.stage,
      coalesce(r.total_tokens, 0)::bigint as tokens,
      coalesce(r.prompt_tokens, 0)::bigint as prompt_tokens,
      coalesce(r.completion_tokens, 0)::bigint as completion_tokens,
      r.reported_cost_usd,
      r.cost_known,
      case
        when r.finished_at is not null and r.started_at is not null
          then extract(epoch from (r.finished_at - r.started_at))
        else null
      end as duration_seconds
    from public.project_runs r
   where r.started_at >= v_start and r.started_at < v_now
  ),
  grouped as (
    select
      model,
      count(*) as requests,
      count(*) filter (where stage = 'completed') as completed,
      count(*) filter (where stage in ('failed', 'interrupted')) as failed,
      coalesce(sum(tokens), 0) as tokens,
      coalesce(sum(prompt_tokens), 0) as prompt_tokens,
      coalesce(sum(completion_tokens), 0) as completion_tokens,
      coalesce(sum(reported_cost_usd) filter (where cost_known), 0) as cost_usd,
      count(*) filter (where cost_known) as cost_known_runs,
      count(*) filter (where not cost_known) as cost_unknown_runs,
      percentile_cont(0.5) within group (order by duration_seconds) as p50,
      percentile_cont(0.95) within group (order by duration_seconds) as p95
    from runs
   where v_model is null or model = v_model
   group by model
  )
  select
    coalesce(count(*), 0),
    coalesce(jsonb_agg(
      jsonb_build_object(
        'model', grouped.model,
        'requests', grouped.requests,
        'completed', grouped.completed,
        'failed', grouped.failed,
        'tokens', grouped.tokens,
        'promptTokens', grouped.prompt_tokens,
        'completionTokens', grouped.completion_tokens,
        'costUsd', grouped.cost_usd,
        'costKnownRuns', grouped.cost_known_runs,
        'costUnknownRuns', grouped.cost_unknown_runs,
        'durationP50', grouped.p50,
        'durationP95', grouped.p95
      ) order by grouped.requests desc, grouped.model
    ), '[]'::jsonb)
  into v_total, v_models
  from grouped;

  if to_regclass('public.ai_usage_attempts') is not null then
    execute $q$
      select coalesce(jsonb_agg(row_json order by created_at desc), '[]'::jsonb)
      from (
        select
          a.created_at,
          jsonb_build_object(
            'id', a.id,
            'model', a.model,
            'provider', a.provider,
            'role', a.role,
            'taskKey', a.task_key,
            'attemptIndex', a.attempt_index,
            'promptTokens', a.prompt_tokens,
            'completionTokens', a.completion_tokens,
            'totalTokens', a.total_tokens,
            'usageSource', a.usage_source,
            'estimatedCostUsd', a.estimated_cost_usd,
            'actualCostUsd', a.actual_cost_usd,
            'costSource', a.cost_source,
            'reconciliationStatus', a.reconciliation_status,
            'uncertain', a.uncertain,
            'providerRequestId', a.provider_request_id,
            'responseId', a.response_id,
            'generationId', a.generation_id,
            'upstreamProvider', a.upstream_provider,
            'stage', a.stage,
            'batchIndex', a.batch_index,
            'phaseAttempt', a.phase_attempt,
            'maxTokens', a.max_tokens,
            'startedAt', a.started_at,
            'endedAt', a.ended_at,
            'latencyMs', a.latency_ms,
            'errorClass', a.error_class,
            'createdAt', a.created_at
          ) as row_json
        from public.ai_usage_attempts a
       where a.created_at >= $1 and a.created_at < $2
         and ($3 = '' or a.model = $3)
       order by a.created_at desc
       limit $4 offset $5
      ) page
    $q$
    into v_attempts
    using v_start, v_now, coalesce(v_model, ''), v_limit, v_offset;
  else
    v_attempts := '[]'::jsonb;
  end if;

  return jsonb_build_object(
    'period', p_period,
    'window', jsonb_build_object('start', v_start, 'end', v_now),
    'summary', v_summary,
    'models', v_models,
    'modelTotal', coalesce(v_total, 0),
    'attempts', v_attempts,
    'attemptsAvailable', to_regclass('public.ai_usage_attempts') is not null
  );
end;
$$;

comment on function public.admin_ai_usage(text, text, integer, integer) is
  'Admin-only AI usage aggregate with shared Asia/Kolkata windows and per-request OpenRouter identity/timing projection. Run cost remains provider-reported only.';
revoke all on function public.admin_ai_usage(text, text, integer, integer) from public, anon;
grant execute on function public.admin_ai_usage(text, text, integer, integer) to authenticated, service_role;

-- ── 5. Capability marker ────────────────────────────────────────────────────

create or replace function public.provider_request_usage_schema_version()
returns integer
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  select 86;
$$;

revoke all on function public.provider_request_usage_schema_version() from public, anon;
grant execute on function public.provider_request_usage_schema_version()
  to authenticated, service_role;

comment on function public.provider_request_usage_schema_version() is
  'Capability marker for the canonical engineering model and per-request OpenRouter usage reporting introduced by migration 86.';

commit;
