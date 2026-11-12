-- Mavly — generation queue capacity: admit a backlog, bound execution
--
-- ═══ WHY THIS EXISTS ═════════════════════════════════════════════════════════
--
-- Migration 16 made one `project_runs` row one durable job, but admission still
-- counted EVERY unfinished row against 2 runs per user and 8 globally. A row in
-- `queued` or `retry_wait` is durable, accepted work — not an executing job — yet
-- it consumed an execution slot. The result was a queue that could never hold a
-- backlog: the ninth accepted request was refused, so a 1,000-request spike was
-- rejected instead of queued.
--
-- This migration separates three different limits that were conflated:
--
--   EXECUTION   how many jobs may run at once (unchanged: 2 per user,
--               8 globally). Enforced at CLAIM time, where a job actually
--               starts running, and unchanged by this migration's semantics.
--   BACKLOG     how much accepted work may wait. This is the queue. It is
--               bounded so a single abuser or an outage cannot grow an
--               unbounded table, but it is deliberately far larger than the
--               execution limit.
--   PROJECT     one unfinished run per project (unchanged).
--
-- ⚠️ THIS DOES NOT CLAIM 1,000 CONCURRENT PROVIDER CALLS. It claims 1,000
-- accepted, durable, fairly-ordered jobs with at most 8 executing at a time.
-- Throughput scales with the number of worker replicas and their configured
-- in-flight ticks; the provider's own quota remains the binding limit.
--
-- ⚠️ ADDITIVE AND NON-DESTRUCTIVE. No row is deleted or rewritten. The function
-- signatures, return shapes and grants are unchanged, so the credit-aware
-- wrapper (`create_generation_job_with_credits`) and every current caller keep
-- working. Exactly one new reader function is added.
--
-- Apply after 62 (and after 16/32) before relying on backlog admission.

begin;

-- ── 1. Admission: count EXECUTING work against execution limits, and the
--       whole accepted backlog against a much larger queue limit. ───────────

create or replace function public.create_generation_job(
  p_project_id text,
  p_model text,
  p_prompt text,
  p_idempotency_key text default null,
  p_dispatch_mode text default 'inline'
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  -- ── Execution and backlog are different budgets ──────────────────────────
  c_user_backlog_limit constant integer := 10;
  c_global_backlog_limit constant integer := 2000;
  c_stale interval := interval '10 minutes';
  v_uid uuid := auth.uid();
  v_key text := nullif(left(btrim(coalesce(p_idempotency_key, '')), 200), '');
  v_mode text := lower(btrim(coalesce(p_dispatch_mode, 'inline')));
  v_run public.project_runs;
  v_unfinished_user integer;
  v_unfinished_global integer;
begin
  if v_uid is null then
    raise exception 'UNAUTHENTICATED' using errcode = '28000';
  end if;

  if v_mode not in ('inline', 'worker') then
    raise exception 'INVALID_DISPATCH_MODE' using errcode = '22023';
  end if;

  if not exists (
    select 1 from public.projects p
    where p.project_id = p_project_id and p.user_id = v_uid
  ) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  perform pg_advisory_xact_lock(hashtext('mavly:create_generation_job'));

  /*
   * Stale recovery is limited to runs a worker actually claimed, plus queued
   * inline runs whose after() never started. A queued worker job (dispatch_mode
   * = 'worker') is not interrupted by queue age.
   */
  update public.project_runs r
  set status = 'error',
      stage = 'interrupted',
      finished_at = now(),
      last_progress_at = now(),
      error_message = coalesce(r.error_message, 'The run was interrupted before completion.'),
      error_code = coalesce(r.error_code, 'RUN_INTERRUPTED')
  where r.finished_at is null
    and (
      (
        r.stage in ('validating', 'generating', 'retrying')
        and r.lease_token is null
        and coalesce(r.heartbeat_at, r.started_at) < now() - c_stale
      )
      or
      (
        r.stage = 'queued'
        and r.dispatch_mode = 'inline'
        and coalesce(r.heartbeat_at, r.started_at) < now() - c_stale
      )
    );

  if v_key is not null then
    select * into v_run
    from public.project_runs r
    where r.project_id = p_project_id and r.idempotency_key = v_key
    order by r.started_at desc
    limit 1;
    if found then
      return jsonb_build_object('status', 'existing', 'run', to_jsonb(v_run));
    end if;
  end if;

  select * into v_run
  from public.project_runs r
  where r.project_id = p_project_id and r.finished_at is null
  order by r.started_at desc
  limit 1;
  if found then
    return jsonb_build_object('status', 'conflict', 'run', to_jsonb(v_run));
  end if;

  /*
   * The backlog limit counts every unfinished row, including queued and
   * retry_wait, because those rows are accepted work that must be stored. It is
   * the backpressure valve: past it the admission is refused honestly rather
   * than growing without bound.
   */
  select count(*) into v_unfinished_user
  from public.project_runs r
  join public.projects p on p.project_id = r.project_id
  where p.user_id = v_uid and r.finished_at is null;

  if v_unfinished_user >= c_user_backlog_limit then
    return jsonb_build_object(
      'status', 'rate_limited',
      'scope', 'user',
      'retryAfterSeconds', 30
    );
  end if;

  select count(*) into v_unfinished_global
  from public.project_runs r
  where r.finished_at is null;

  if v_unfinished_global >= c_global_backlog_limit then
    return jsonb_build_object(
      'status', 'rate_limited',
      'scope', 'global',
      'retryAfterSeconds', 30
    );
  end if;

  insert into public.project_runs (
    project_id, status, stage, model, prompt, idempotency_key,
    heartbeat_at, last_progress_at, dispatch_mode
  ) values (
    p_project_id,
    'init',
    'queued',
    p_model,
    left(p_prompt, 32000),
    v_key,
    now(),
    now(),
    v_mode
  )
  returning * into v_run;

  return jsonb_build_object('status', 'created', 'run', to_jsonb(v_run));

exception
  when unique_violation then
    select * into v_run
    from public.project_runs r
    where r.project_id = p_project_id and r.finished_at is null
    order by r.started_at desc
    limit 1;
    if found then
      return jsonb_build_object('status', 'conflict', 'run', to_jsonb(v_run));
    end if;
    raise;
end;
$$;

revoke all on function public.create_generation_job(text, text, text, text, text) from public;
revoke all on function public.create_generation_job(text, text, text, text, text) from anon;
grant execute on function public.create_generation_job(text, text, text, text, text) to authenticated;

comment on function public.create_generation_job(text, text, text, text, text) is
  'Atomic generation admission. Bounds the accepted backlog (10 per user / 2000 globally); execution capacity is enforced separately at claim time.';

-- ── 2. Resume guard: a finished row may only re-enter the backlog ───────────
--
-- The trigger from migration 10 applied the old 2/8 unfinished limits to a
-- resume. It now applies the backlog limits, so a resume can queue behind work
-- instead of being refused because the worker is busy. Execution is still
-- capped by `claim_generation_job`, which refuses to start a run that would
-- exceed the per-user or global execution limit.

create or replace function public.enforce_active_run_limit()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  c_user_backlog_limit constant integer := 10;
  c_global_backlog_limit constant integer := 2000;
  v_user uuid;
  v_unfinished_user integer;
  v_unfinished_global integer;
begin
  if new.finished_at is not null then
    return new;
  end if;
  /*
   * Only a transition INTO the unfinished set is guarded. A stage change on an
   * already-unfinished row (queued -> validating at claim, or a heartbeat) must
   * never be refused: the claim fence and the execution caps own that decision,
   * and a trigger refusal there would strand an already-accepted job.
   */
  if tg_op = 'UPDATE' and old.finished_at is null then
    return new;
  end if;

  perform pg_advisory_xact_lock(hashtext('mavly:create_generation_job'));

  select p.user_id into v_user
  from public.projects p
  where p.project_id = new.project_id;

  if v_user is null then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  select count(*) into v_unfinished_user
  from public.project_runs r
  join public.projects p on p.project_id = r.project_id
  where p.user_id = v_user and r.finished_at is null and r.id <> new.id;

  if v_unfinished_user >= c_user_backlog_limit then
    raise exception 'RATE_LIMITED_USER' using errcode = 'P0001';
  end if;

  select count(*) into v_unfinished_global
  from public.project_runs r
  where r.finished_at is null and r.id <> new.id;

  if v_unfinished_global >= c_global_backlog_limit then
    raise exception 'RATE_LIMITED_GLOBAL' using errcode = 'P0001';
  end if;

  return new;
end;
$$;

revoke all on function public.enforce_active_run_limit() from public;
revoke all on function public.enforce_active_run_limit() from anon;
grant execute on function public.enforce_active_run_limit() to authenticated;

comment on function public.enforce_active_run_limit() is
  'Guards a run entering (or re-entering) the unfinished set against the backlog limits. Execution caps are enforced by claim_generation_job.';

-- The trigger definition itself is unchanged (same name, timing and columns).
drop trigger if exists project_runs_active_limit on public.project_runs;
create trigger project_runs_active_limit
before insert or update of finished_at, stage on public.project_runs
for each row execute function public.enforce_active_run_limit();

-- ── 3. Claim guard: the only place execution concurrency is decided ─────────
--
-- Before this migration, admission's unfinished count was the de facto
-- concurrency control. Now that a backlog is allowed, the claim must enforce
-- the execution caps itself:
--
--   · at most 8 runs in an executing stage globally;
--   · at most 2 for the claimed run's owner;
--   · FIFO by ready time, then id, with SKIP LOCKED for multiple workers.
--
-- The advisory lock serializes the count-and-claim decision. Without it two
-- workers could both observe 7 running jobs and both claim, overshooting the
-- provider concurrency budget.

create or replace function public.claim_generation_job(
  p_worker_id text,
  p_lease_seconds integer default 420,
  p_project_ids text[] default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  c_global_execution_limit constant integer := 8;
  c_user_execution_limit constant integer := 2;
  v_lease integer := greatest(60, least(coalesce(p_lease_seconds, 420), 900));
  v_run public.project_runs;
  v_user uuid;
  v_worker text := left(btrim(coalesce(p_worker_id, '')), 120);
  v_executing_global integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if v_worker = '' then
    raise exception 'INVALID_WORKER' using errcode = '22023';
  end if;

  /*
   * Serialize the concurrency decision with admission and with other claims.
   * The lock is transaction-scoped and claims are short, so this bounds
   * correctness rather than throughput.
   */
  perform pg_advisory_xact_lock(hashtext('mavly:claim_generation_job'));

  select count(*) into v_executing_global
  from public.project_runs r
  where r.finished_at is null
    and r.stage in ('validating', 'generating', 'retrying');

  if v_executing_global >= c_global_execution_limit then
    return jsonb_build_object('status', 'empty');
  end if;

  select r.* into v_run
  from public.project_runs r
  join public.projects p on p.project_id = r.project_id
  where r.finished_at is null
    and r.dispatch_mode = 'worker'
    and r.stage in ('queued', 'retry_wait')
    and (r.next_attempt_at is null or r.next_attempt_at <= now())
    and (p_project_ids is null or r.project_id = any (p_project_ids))
    and (
      select count(*)
      from public.project_runs busy
      join public.projects bp on bp.project_id = busy.project_id
      where bp.user_id = p.user_id
        and busy.finished_at is null
        and busy.stage in ('validating', 'generating', 'retrying')
    ) < c_user_execution_limit
  order by coalesce(r.next_attempt_at, r.enqueued_at), r.id
  for update of r skip locked
  limit 1;

  if not found then
    return jsonb_build_object('status', 'empty');
  end if;

  select p.user_id into v_user
  from public.projects p
  where p.project_id = v_run.project_id;

  if v_user is null then
    update public.project_runs r
    set status = 'error',
        stage = 'failed',
        finished_at = now(),
        dead_lettered_at = now(),
        lease_token = null,
        lease_expires_at = null,
        error_code = 'PROJECT_MISSING',
        last_error_class = 'project_missing',
        last_error_summary = 'The project no longer exists.'
    where r.id = v_run.id;
    return jsonb_build_object('status', 'dead_letter', 'reason', 'project_missing');
  end if;

  if v_run.job_attempt >= v_run.max_job_attempts then
    update public.project_runs r
    set status = 'error',
        stage = 'failed',
        finished_at = now(),
        dead_lettered_at = now(),
        lease_token = null,
        lease_expires_at = null,
        error_code = 'JOB_ATTEMPTS_EXHAUSTED',
        last_error_class = 'attempts_exhausted',
        last_error_summary = 'The job reached its attempt limit before it could be claimed.'
    where r.id = v_run.id;

    insert into public.project_messages (project_id, author, message, message_type)
    values (
      v_run.project_id,
      'agent',
      'The generation stopped after reaching its attempt limit. You can resume this run from the workspace.',
      'error'
    );

    return jsonb_build_object('status', 'dead_letter', 'reason', 'attempts_exhausted');
  end if;

  update public.project_runs r
  set status = 'init',
      stage = 'validating',
      job_attempt = r.job_attempt + 1,
      lease_token = gen_random_uuid(),
      lease_expires_at = now() + make_interval(secs => v_lease),
      claimed_at = now(),
      heartbeat_at = now(),
      last_progress_at = now(),
      dispatched_at = now(),
      worker_id = v_worker,
      next_attempt_at = null,
      error_code = null,
      retry_after_seconds = null
  where r.id = v_run.id
  returning * into v_run;

  return jsonb_build_object(
    'status', 'claimed',
    'run', to_jsonb(v_run),
    'user_id', v_user,
    'lease_seconds', v_lease
  );
end;
$$;

revoke all on function public.claim_generation_job(text, integer, text[]) from public;
revoke all on function public.claim_generation_job(text, integer, text[]) from anon;
revoke all on function public.claim_generation_job(text, integer, text[]) from authenticated;
grant execute on function public.claim_generation_job(text, integer, text[]) to service_role;

comment on function public.claim_generation_job(text, integer, text[]) is
  'Service-role only. Claims one ready job in FIFO order while enforcing the per-user (2) and global (8) EXECUTION caps; writes the fencing lease token.';

-- ── 4. Queue capability marker ──────────────────────────────────────────────
--
-- Deliberately separate from `generation_worker_schema_version()` (32): a
-- deployment without this migration still runs the worker with the old, smaller
-- admission window. The worker does not fail closed on 63; it reports the
-- capability instead, so an un-applied migration degrades throughput and never
-- stops generation.

create or replace function public.generation_queue_schema_version()
returns integer
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  select 63;
$$;

revoke all on function public.generation_queue_schema_version() from public;
revoke all on function public.generation_queue_schema_version() from anon;
grant execute on function public.generation_queue_schema_version() to authenticated, service_role;

comment on function public.generation_queue_schema_version() is
  'Generation queue capacity marker. 63 means admitted backlog (10/user, 2000 global) is separate from execution caps (2/user, 8 global enforced at claim).';

commit;
