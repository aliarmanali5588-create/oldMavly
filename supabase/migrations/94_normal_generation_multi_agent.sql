-- ═══ NORMAL-GENERATION ADAPTIVE AGENTS: WORKER-SAFE DURABLE ATTACHMENT ════════
--
-- This is a forward-only, additive migration. It does NOT rewrite migrations
-- 86, 90, 91 or 93 and does not change generation, lease, credit, snapshot,
-- verification, runtime or hosting state.
--
-- Why it exists:
--   Migration 90's write RPCs derive the owner from `auth.uid()`. The durable
--   Railway worker uses a confined service-role client, so it cannot call them
--   without inventing a session. Migration 86's `ai_usage_attempts.stage` check
--   admits only `manifest|batch|repair` and hardcodes the engineering role, so
--   an Architect/Reviewer/Tester call cannot be recorded there without lying.
--
-- What it adds:
--   · run/lease/conversation/idempotency/submission/source bindings on migration 90 tasks;
--   · explicit Tester proposed/added/executed/passed evidence on handoffs;
--   · one owner-readable review-usage table with `stage = 'review'`;
--   · service-role-only, Railway-proofed, lease-fenced RPCs for begin, handoff,
--     usage and terminal result;
--   · a schema marker for an explicit application preflight.
--
-- Dependencies: 16, 71, 75, 86, 90 (and 03 for projects/runs). Apply after 93.
-- Status: NOT applied by an agent. A missing marker fails the normal-generation
-- review attachment closed; it never fabricates durable orchestration state.

begin;

-- ── 1. Additive run bindings on migration 90 tasks ───────────────────────────

alter table public.agent_review_tasks
  add column if not exists run_id uuid references public.project_runs (id) on delete cascade,
  add column if not exists conversation_id text,
  add column if not exists idempotency_key text,
  add column if not exists submission_key text,
  add column if not exists source_hash text,
  add column if not exists snapshot_id uuid references public.project_snapshots (id) on delete set null,
  add column if not exists worker_id text,
  add column if not exists lease_token uuid,
  add column if not exists claimed_at timestamptz,
  add column if not exists review_started_at timestamptz;

alter table public.agent_review_tasks
  drop constraint if exists agent_review_tasks_normal_generation_binding_check;
alter table public.agent_review_tasks
  add constraint agent_review_tasks_normal_generation_binding_check check (
    (conversation_id is null or char_length(conversation_id) between 1 and 200)
    and (idempotency_key is null or char_length(idempotency_key) between 1 and 200)
    and (submission_key is null or submission_key ~ '^[a-f0-9]{64}$')
    and (source_hash is null or source_hash ~ '^[a-f0-9]{64}$')
    and (worker_id is null or worker_id = 'railway-generation-worker')
  );

create unique index if not exists agent_review_tasks_run_submission_key
  on public.agent_review_tasks (project_id, run_id, submission_key)
  where submission_key is not null;

create index if not exists agent_review_tasks_run_idx
  on public.agent_review_tasks (run_id, created_at desc);

comment on column public.agent_review_tasks.idempotency_key is
  'The run''s own persisted clientRequestId identity, echoed for audit binding. The review submission key hashes it but never lets a browser choose it.';
comment on column public.agent_review_tasks.submission_key is
  'Server-derived SHA-256 of project, run, conversation, run idempotency, source and review sequence. A duplicate delivery returns the same task instead of billing or writing a second review.';
comment on column public.agent_review_tasks.source_hash is
  'Hash of the exact generated source the review observed. Bound to a durable batch of the same run.';

-- ── 2. Explicit Tester evidence on migration 90 handoffs ─────────────────────

alter table public.agent_review_handoffs
  add column if not exists test_evidence jsonb not null default '{}'::jsonb,
  add column if not exists normal_generation_key text;

/**
 * Migration 90's journal is intentionally append-only and has no uniqueness
 * on (task, agent, cycle). Do not add one globally: an operator may already
 * have legitimate historical rows with repeated agent/cycle values. The worker
 * writes a server-derived key only on its own rows, so duplicate delivery is
 * idempotent without refusing or rewriting existing history.
 */
create unique index if not exists agent_review_handoffs_worker_key
  on public.agent_review_handoffs (normal_generation_key)
  where normal_generation_key is not null;

comment on column public.agent_review_handoffs.normal_generation_key is
  'Server-derived deterministic worker key for task/agent/cycle. Null on historical migration-90 owner-API rows; only worker-written rows are deduplicated.';
comment on column public.agent_review_handoffs.test_evidence is
  'Separate proposed/added/executed/passed Tester lists. Mavly never promotes one category into another and never treats this field as a test run.';

-- ── 3. Review-specific provider usage ────────────────────────────────────────

create table if not exists public.agent_review_run_usage (
  id uuid primary key default gen_random_uuid(),
  attempt_id uuid not null unique,
  task_id uuid not null references public.agent_review_tasks (id) on delete cascade,
  project_id text not null references public.projects (project_id) on delete cascade,
  run_id uuid not null references public.project_runs (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  agent text not null check (agent in ('architect', 'reviewer', 'tester')),
  stage text not null default 'review' check (stage = 'review'),
  requested_model text not null check (char_length(requested_model) between 1 and 200),
  model text,
  upstream_provider text,
  response_id text,
  generation_id text,
  provider_request_id text,
  status integer,
  finish_reason text,
  prompt_tokens integer,
  completion_tokens integer,
  total_tokens integer,
  reasoning_tokens integer,
  cached_read_tokens integer,
  cached_write_tokens integer,
  max_tokens integer,
  actual_cost_usd numeric(20, 9),
  cost_known boolean not null default false,
  error_code text,
  cost_evidence jsonb not null default '{}'::jsonb,
  started_at timestamptz not null,
  ended_at timestamptz not null,
  latency_ms integer not null default 0,
  created_at timestamptz not null default now(),
  constraint agent_review_run_usage_cost_consistency
    check ((cost_known and actual_cost_usd is not null and actual_cost_usd >= 0)
           or ((not cost_known) and actual_cost_usd is null)),
  constraint agent_review_run_usage_token_checks
    check (
      (prompt_tokens is null or prompt_tokens >= 0)
      and (completion_tokens is null or completion_tokens >= 0)
      and (total_tokens is null or total_tokens >= 0)
      and (reasoning_tokens is null or reasoning_tokens >= 0)
      and (cached_read_tokens is null or cached_read_tokens >= 0)
      and (cached_write_tokens is null or cached_write_tokens >= 0)
      and (max_tokens is null or max_tokens > 0)
      and (status is null or status >= 0)
      and latency_ms >= 0
      and ended_at >= started_at
    )
);

create index if not exists agent_review_run_usage_task_idx
  on public.agent_review_run_usage (task_id, created_at);
create index if not exists agent_review_run_usage_run_idx
  on public.agent_review_run_usage (run_id, created_at desc);

alter table public.agent_review_run_usage enable row level security;

drop policy if exists agent_review_run_usage_owner_select on public.agent_review_run_usage;
create policy agent_review_run_usage_owner_select on public.agent_review_run_usage
  for select to authenticated
  using (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.projects p
      where p.project_id = agent_review_run_usage.project_id
        and p.user_id = (select auth.uid())
    )
  );

revoke all on table public.agent_review_run_usage from public, anon, authenticated, service_role;
grant select on table public.agent_review_run_usage to authenticated;

-- ── 4. Shared run/lease proof ────────────────────────────────────────────────

create or replace function public.assert_normal_generation_review_owner(
  p_project_id text,
  p_run_id uuid,
  p_claim_secret text,
  p_worker_id text,
  p_lease_token uuid,
  p_claimed_at timestamptz
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid;
  v_run public.project_runs%rowtype;
begin
  perform mavly_private.assert_generation_worker_claim(p_claim_secret, p_worker_id);

  select p.user_id into v_user
  from public.projects p
  where p.project_id = p_project_id;
  if v_user is null then
    raise exception 'PROJECT_NOT_FOUND' using errcode = '42501';
  end if;

  select * into v_run
  from public.project_runs r
  where r.id = p_run_id and r.project_id = p_project_id;
  if not found then
    raise exception 'RUN_NOT_FOUND' using errcode = '42501';
  end if;
  if v_run.finished_at is not null
     or v_run.dispatch_mode <> 'worker'
     or v_run.worker_id is distinct from 'railway-generation-worker'
     or v_run.lease_token is null
     or v_run.lease_token <> p_lease_token
     or v_run.lease_expires_at is null
     or v_run.lease_expires_at <= now()
     or v_run.cancellation_requested_at is not null then
    raise exception 'LEASE_NOT_OWNED' using errcode = '42501';
  end if;
  if p_claimed_at is not null and v_run.claimed_at is distinct from p_claimed_at then
    raise exception 'CLAIM_STALE' using errcode = '42501';
  end if;

  return v_user;
end;
$$;

revoke all on function public.assert_normal_generation_review_owner(text, uuid, text, text, uuid, timestamptz)
  from public, anon, authenticated, service_role;

comment on function public.assert_normal_generation_review_owner(text, uuid, text, text, uuid, timestamptz) is
  'Verifies the Railway claim proof, project owner and exact live run lease. Never derives identity from a browser.';

-- ── 4b. Restore the review binding on a resumed worker attempt ───────────────

create or replace function public.get_normal_generation_review_for_run(
  p_claim_secret text,
  p_worker_id text,
  p_project_id text,
  p_run_id uuid,
  p_lease_token uuid,
  p_claimed_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_owner uuid;
  v_task public.agent_review_tasks%rowtype;
begin
  v_owner := public.assert_normal_generation_review_owner(
    p_project_id, p_run_id, p_claim_secret, p_worker_id, p_lease_token, p_claimed_at
  );
  select * into v_task
  from public.agent_review_tasks t
  where t.project_id = p_project_id and t.run_id = p_run_id and t.user_id = v_owner
  order by t.created_at desc, t.id desc
  limit 1;
  if not found then
    return null;
  end if;
  return jsonb_build_object(
    'task_id', v_task.id,
    'submission_key', v_task.submission_key,
    'source_hash', v_task.source_hash,
    'conversation_id', v_task.conversation_id,
    'idempotency_key', v_task.idempotency_key,
    'snapshot_id', v_task.snapshot_id,
    'status', v_task.status,
    'verdict', v_task.verdict,
    'started', (v_task.review_started_at is not null),
    'handoff_count', (
      select count(*) from public.agent_review_handoffs h where h.task_id = v_task.id
    )
  );
end;
$$;

revoke all on function public.get_normal_generation_review_for_run(text, text, text, uuid, uuid, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.get_normal_generation_review_for_run(text, text, text, uuid, uuid, timestamptz)
  to service_role;

comment on function public.get_normal_generation_review_for_run(text, text, text, uuid, uuid, timestamptz) is
  'Restores the exact review binding of this run under the current Railway lease. A resumed attempt never invents a second submission key.';

-- ── 5. Begin one idempotent review attachment ────────────────────────────────

create or replace function public.begin_normal_generation_review(
  p_claim_secret text,
  p_worker_id text,
  p_project_id text,
  p_run_id uuid,
  p_user_id uuid,
  p_lease_token uuid,
  p_claimed_at timestamptz,
  p_submission_key text,
  p_conversation_id text,
  p_idempotency_key text,
  p_source_hash text,
  p_snapshot_id uuid,
  p_objective text,
  p_action text,
  p_complexity text,
  p_risk text,
  p_plan jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_owner uuid;
  v_task_id uuid;
  v_batch_hash text;
  v_created boolean := false;
  v_status text;
  v_verdict text;
  v_handoff_count integer := 0;
  v_started boolean := false;
begin
  v_owner := public.assert_normal_generation_review_owner(
    p_project_id, p_run_id, p_claim_secret, p_worker_id, p_lease_token, p_claimed_at
  );
  if v_owner <> p_user_id then
    raise exception 'OWNER_MISMATCH' using errcode = '42501';
  end if;
  if p_submission_key is null or p_submission_key !~ '^[a-f0-9]{64}$'
     or p_source_hash is null or p_source_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'INVALID_REVIEW_BINDING' using errcode = '22023';
  end if;

  -- A resume may reopen a review bound to the first batch while a bounded
  -- engine rework has already checkpointed a later batch. Accept any VERIFIED
  -- batch of this run; never invent a new binding or pay for a second review.
  select b.source_hash into v_batch_hash
  from public.project_run_batches b
  where b.run_id = p_run_id and b.status = 'done'
    and b.source_hash = p_source_hash
  limit 1;
  if v_batch_hash is null then
    raise exception 'SOURCE_HASH_MISMATCH' using errcode = '22023';
  end if;

  if p_snapshot_id is not null and not exists (
    select 1 from public.project_snapshots s
    where s.id = p_snapshot_id and s.project_id = p_project_id and s.user_id = v_owner
  ) then
    raise exception 'SNAPSHOT_NOT_OWNED' using errcode = '42501';
  end if;

  insert into public.agent_review_tasks (
    project_id, user_id, objective, action, complexity, risk, plan,
    run_id, conversation_id, idempotency_key, submission_key, source_hash, snapshot_id,
    worker_id, lease_token, claimed_at, status
  ) values (
    p_project_id, v_owner, left(p_objective, 4000), left(p_action, 40),
    p_complexity, p_risk, coalesce(p_plan, '{}'::jsonb),
    p_run_id, nullif(p_conversation_id, ''), nullif(p_idempotency_key, ''),
    p_submission_key, p_source_hash, p_snapshot_id,
    'railway-generation-worker', p_lease_token, p_claimed_at, 'running'
  )
  on conflict (project_id, run_id, submission_key)
    where submission_key is not null
  do nothing
  returning id into v_task_id;

  if v_task_id is not null then
    v_created := true;
  else
    -- A repeated delivery may only reuse an identical binding. It never
    -- changes the source, lease, snapshot or verdict of an existing review.
    select t.id into v_task_id
    from public.agent_review_tasks t
    where t.project_id = p_project_id and t.run_id = p_run_id
      and t.submission_key = p_submission_key
      and t.source_hash = p_source_hash
      and t.conversation_id is not distinct from nullif(p_conversation_id, '')
      and t.idempotency_key is not distinct from nullif(p_idempotency_key, '')
      and t.snapshot_id is not distinct from p_snapshot_id;
    if v_task_id is null then
      raise exception 'SUBMISSION_CONFLICT' using errcode = '23505';
    end if;
  end if;

  select t.status,
         t.verdict,
         (t.review_started_at is not null),
         (select count(*) from public.agent_review_handoffs h where h.task_id = t.id)
  into v_status, v_verdict, v_started, v_handoff_count
  from public.agent_review_tasks t
  where t.id = v_task_id;

  return jsonb_build_object(
    'task_id', v_task_id,
    'created', v_created,
    'status', v_status,
    'verdict', v_verdict,
    'started', v_started,
    'handoff_count', v_handoff_count
  );
end;
$$;

revoke all on function public.begin_normal_generation_review(text, text, text, uuid, uuid, uuid, timestamptz, text, text, text, text, uuid, text, text, text, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.begin_normal_generation_review(text, text, text, uuid, uuid, uuid, timestamptz, text, text, text, text, uuid, text, text, text, text, jsonb)
  to service_role;

comment on function public.begin_normal_generation_review(text, text, text, uuid, uuid, uuid, timestamptz, text, text, text, text, uuid, text, text, text, text, jsonb) is
  'Creates or reuses one worker-owned review task, fenced by the exact Railway lease and generated source hash. A duplicate reports the existing terminal state instead of billing again.';

-- ── 5b. Claim the right to make the first review call ────────────────────────

create or replace function public.claim_normal_generation_review_start(
  p_claim_secret text,
  p_worker_id text,
  p_task_id uuid,
  p_project_id text,
  p_run_id uuid,
  p_lease_token uuid,
  p_claimed_at timestamptz
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_owner uuid;
begin
  v_owner := public.assert_normal_generation_review_owner(
    p_project_id, p_run_id, p_claim_secret, p_worker_id, p_lease_token, p_claimed_at
  );
  update public.agent_review_tasks t
  set review_started_at = now()
  where t.id = p_task_id
    and t.project_id = p_project_id
    and t.run_id = p_run_id
    and t.user_id = v_owner
    and t.status = 'running'
    and t.review_started_at is null;
  return found;
end;
$$;

revoke all on function public.claim_normal_generation_review_start(text, text, uuid, text, uuid, uuid, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.claim_normal_generation_review_start(text, text, uuid, text, uuid, uuid, timestamptz)
  to service_role;

comment on function public.claim_normal_generation_review_start(text, text, uuid, text, uuid, uuid, timestamptz) is
  'Atomically admits exactly one delivery to make the first paid review call. A later delivery blocks instead of paying twice or completing an unfinished review.';

-- ── 6. Record one agent handoff ──────────────────────────────────────────────

create or replace function public.record_normal_generation_handoff(
  p_claim_secret text,
  p_worker_id text,
  p_task_id uuid,
  p_project_id text,
  p_run_id uuid,
  p_lease_token uuid,
  p_claimed_at timestamptz,
  p_agent text,
  p_model_id text,
  p_provider text,
  p_routing_reason text,
  p_cycle integer,
  p_status text,
  p_objective text,
  p_analysis text,
  p_decisions jsonb,
  p_assumptions jsonb,
  p_files_inspected jsonb,
  p_files_changed jsonb,
  p_risks jsonb,
  p_open_questions jsonb,
  p_acceptance_criteria jsonb,
  p_recommended_next_action text,
  p_findings jsonb,
  p_test_evidence jsonb,
  p_confidence numeric,
  p_prompt_tokens integer,
  p_completion_tokens integer,
  p_total_tokens integer,
  p_cost_usd numeric,
  p_cost_known boolean,
  p_started_at timestamptz,
  p_completed_at timestamptz
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_owner uuid;
  v_task public.agent_review_tasks%rowtype;
  v_id uuid;
begin
  v_owner := public.assert_normal_generation_review_owner(
    p_project_id, p_run_id, p_claim_secret, p_worker_id, p_lease_token, p_claimed_at
  );
  select * into v_task from public.agent_review_tasks t
  where t.id = p_task_id and t.project_id = p_project_id and t.run_id = p_run_id
    and t.user_id = v_owner and t.status = 'running'
    and t.review_started_at is not null;
  if not found then
    raise exception 'TASK_NOT_RUNNING' using errcode = '42501';
  end if;

  insert into public.agent_review_handoffs (
    task_id, project_id, user_id, agent, model_id, provider, routing_reason, cycle,
    normal_generation_key,
    status, objective, analysis, decisions, assumptions, files_inspected,
    files_changed, risks, open_questions, acceptance_criteria,
    recommended_next_action, findings, test_evidence, confidence,
    prompt_tokens, completion_tokens, total_tokens, cost_usd, cost_known,
    started_at, completed_at
  ) values (
    p_task_id, p_project_id, v_owner, p_agent, p_model_id, p_provider, p_routing_reason, p_cycle,
    md5(p_task_id::text || ':' || p_agent || ':' || p_cycle::text),
    p_status, left(p_objective, 4000), left(coalesce(p_analysis, ''), 12000),
    coalesce(p_decisions, '[]'::jsonb), coalesce(p_assumptions, '[]'::jsonb),
    coalesce(p_files_inspected, '[]'::jsonb), coalesce(p_files_changed, '[]'::jsonb),
    coalesce(p_risks, '[]'::jsonb), coalesce(p_open_questions, '[]'::jsonb),
    coalesce(p_acceptance_criteria, '[]'::jsonb), p_recommended_next_action,
    coalesce(p_findings, '[]'::jsonb), coalesce(p_test_evidence, '{}'::jsonb),
    coalesce(p_confidence, 0), greatest(p_prompt_tokens, 0), greatest(p_completion_tokens, 0),
    greatest(p_total_tokens, 0), p_cost_usd, coalesce(p_cost_known, false),
    p_started_at, p_completed_at
  )
  on conflict do nothing
  returning id into v_id;

  if v_id is null then
    select h.id into v_id
    from public.agent_review_handoffs h
    where h.normal_generation_key =
      md5(p_task_id::text || ':' || p_agent || ':' || p_cycle::text);
  end if;
  return v_id;
end;
$$;

revoke all on function public.record_normal_generation_handoff(text, text, uuid, text, uuid, uuid, timestamptz, text, text, text, text, integer, text, text, text, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, text, jsonb, jsonb, numeric, integer, integer, integer, numeric, boolean, timestamptz, timestamptz)
  from public, anon, authenticated, service_role;
grant execute on function public.record_normal_generation_handoff(text, text, uuid, text, uuid, uuid, timestamptz, text, text, text, text, integer, text, text, text, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, text, jsonb, jsonb, numeric, integer, integer, integer, numeric, boolean, timestamptz, timestamptz)
  to service_role;

comment on function public.record_normal_generation_handoff(text, text, uuid, text, uuid, uuid, timestamptz, text, text, text, text, integer, text, text, text, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, text, jsonb, jsonb, numeric, integer, integer, integer, numeric, boolean, timestamptz, timestamptz) is
  'Appends one real review handoff for a running, lease-owned review task. Worker rows are idempotent by a server-derived task/agent/cycle key; historical owner-API rows are untouched.';

-- ── 7. Record one review provider attempt ────────────────────────────────────

create or replace function public.record_normal_generation_review_usage(
  p_claim_secret text,
  p_worker_id text,
  p_task_id uuid,
  p_project_id text,
  p_run_id uuid,
  p_lease_token uuid,
  p_claimed_at timestamptz,
  p_attempt_id uuid,
  p_agent text,
  p_requested_model text,
  p_model text,
  p_upstream_provider text,
  p_response_id text,
  p_generation_id text,
  p_provider_request_id text,
  p_status integer,
  p_finish_reason text,
  p_prompt_tokens integer,
  p_completion_tokens integer,
  p_total_tokens integer,
  p_reasoning_tokens integer,
  p_cached_read_tokens integer,
  p_cached_write_tokens integer,
  p_max_tokens integer,
  p_actual_cost_usd numeric,
  p_cost_known boolean,
  p_error_code text,
  p_cost_evidence jsonb,
  p_started_at timestamptz,
  p_ended_at timestamptz,
  p_latency_ms integer
)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_owner uuid;
  v_task public.agent_review_tasks%rowtype;
  v_cost numeric(20, 9) := null;
  v_known boolean := coalesce(p_cost_known, false);
begin
  v_owner := public.assert_normal_generation_review_owner(
    p_project_id, p_run_id, p_claim_secret, p_worker_id, p_lease_token, p_claimed_at
  );
  select * into v_task from public.agent_review_tasks t
  where t.id = p_task_id and t.project_id = p_project_id and t.run_id = p_run_id
    and t.user_id = v_owner and t.status = 'running'
    and t.review_started_at is not null;
  if not found then
    raise exception 'TASK_NOT_RUNNING' using errcode = '42501';
  end if;
  if p_agent not in ('architect', 'reviewer', 'tester') then
    raise exception 'INVALID_REVIEW_ROLE' using errcode = '22023';
  end if;
  if v_known then
    if p_actual_cost_usd is null or p_actual_cost_usd < 0 then
      raise exception 'INVALID_COST' using errcode = '22023';
    end if;
    v_cost := p_actual_cost_usd::numeric(20, 9);
  end if;

  insert into public.agent_review_run_usage (
    attempt_id, task_id, project_id, run_id, user_id, agent, stage,
    requested_model, model, upstream_provider, response_id, generation_id,
    provider_request_id, status, finish_reason, prompt_tokens, completion_tokens,
    total_tokens, reasoning_tokens, cached_read_tokens, cached_write_tokens,
    max_tokens, actual_cost_usd, cost_known, error_code, cost_evidence,
    started_at, ended_at, latency_ms
  ) values (
    p_attempt_id, p_task_id, p_project_id, p_run_id, v_owner, p_agent, 'review',
    left(p_requested_model, 200), p_model, p_upstream_provider, p_response_id,
    p_generation_id, p_provider_request_id, p_status, p_finish_reason,
    p_prompt_tokens, p_completion_tokens, p_total_tokens, p_reasoning_tokens,
    p_cached_read_tokens, p_cached_write_tokens, p_max_tokens, v_cost, v_known,
    p_error_code, coalesce(p_cost_evidence, '{}'::jsonb),
    p_started_at, p_ended_at, greatest(coalesce(p_latency_ms, 0), 0)
  ) on conflict (attempt_id) do nothing;

  if found then
    return 'recorded';
  end if;
  return 'duplicate';
end;
$$;

revoke all on function public.record_normal_generation_review_usage(text, text, uuid, text, uuid, uuid, timestamptz, uuid, text, text, text, text, text, text, text, integer, text, integer, integer, integer, integer, integer, integer, integer, numeric, boolean, text, jsonb, timestamptz, timestamptz, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.record_normal_generation_review_usage(text, text, uuid, text, uuid, uuid, timestamptz, uuid, text, text, text, text, text, text, text, integer, text, integer, integer, integer, integer, integer, integer, integer, numeric, boolean, text, jsonb, timestamptz, timestamptz, integer)
  to service_role;

comment on function public.record_normal_generation_review_usage(text, text, uuid, text, uuid, uuid, timestamptz, uuid, text, text, text, text, text, text, text, integer, text, integer, integer, integer, integer, integer, integer, integer, numeric, boolean, text, jsonb, timestamptz, timestamptz, integer) is
  'Records one real extra Architect/Reviewer/Tester provider call. Repeat attempts with the same id are idempotent; no credit row is touched.';

-- ── 8. Terminal review result ────────────────────────────────────────────────

create or replace function public.finish_normal_generation_review(
  p_claim_secret text,
  p_worker_id text,
  p_task_id uuid,
  p_project_id text,
  p_run_id uuid,
  p_lease_token uuid,
  p_claimed_at timestamptz,
  p_verdict text,
  p_blocker text,
  p_rework_cycles integer,
  p_findings_count integer,
  p_blocking_count integer
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_owner uuid;
  v_task public.agent_review_tasks%rowtype;
  v_status text;
begin
  v_owner := public.assert_normal_generation_review_owner(
    p_project_id, p_run_id, p_claim_secret, p_worker_id, p_lease_token, p_claimed_at
  );
  select * into v_task from public.agent_review_tasks t
  where t.id = p_task_id and t.project_id = p_project_id and t.run_id = p_run_id
    and t.user_id = v_owner;
  if not found then
    raise exception 'TASK_NOT_FOUND' using errcode = '42501';
  end if;
  if p_verdict not in ('completed', 'rework_required', 'blocked', 'failed') then
    raise exception 'INVALID_VERDICT' using errcode = '22023';
  end if;
  v_status := case
    when p_verdict = 'completed' then 'completed'
    when p_verdict = 'failed' then 'failed'
    else 'blocked'
  end;

  update public.agent_review_tasks t
  set status = v_status,
      verdict = left(p_verdict, 64),
      blocker = nullif(left(p_blocker, 200), ''),
      rework_cycles = greatest(coalesce(p_rework_cycles, 0), 0),
      findings_count = greatest(coalesce(p_findings_count, 0), 0),
      blocking_count = greatest(coalesce(p_blocking_count, 0), 0),
      completed_at = now()
  where t.id = p_task_id and t.status = 'running'
    and t.review_started_at is not null;

  if found then
    return jsonb_build_object('status', 'recorded', 'verdict', p_verdict);
  end if;
  if v_task.status = v_status and v_task.verdict = p_verdict then
    return jsonb_build_object('status', 'duplicate', 'verdict', v_task.verdict);
  end if;
  return jsonb_build_object('status', 'refused', 'verdict', v_task.verdict);
end;
$$;

revoke all on function public.finish_normal_generation_review(text, text, uuid, text, uuid, uuid, timestamptz, text, text, integer, integer, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.finish_normal_generation_review(text, text, uuid, text, uuid, uuid, timestamptz, text, text, integer, integer, integer)
  to service_role;

comment on function public.finish_normal_generation_review(text, text, uuid, text, uuid, uuid, timestamptz, text, text, integer, integer, integer) is
  'Writes one terminal review verdict under the exact live route lease. A repeated terminal delivery is idempotent only when the verdict matches.';

-- ── 9. Capability marker ─────────────────────────────────────────────────────

create or replace function public.normal_generation_orchestration_schema_version()
returns integer
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  select 94;
$$;

revoke all on function public.normal_generation_orchestration_schema_version()
  from public, anon;
grant execute on function public.normal_generation_orchestration_schema_version()
  to authenticated, service_role;

comment on function public.normal_generation_orchestration_schema_version() is
  'Marker 94: worker-safe normal-generation review attachment, Tester evidence and review-stage usage are available.';

commit;
