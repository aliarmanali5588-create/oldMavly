-- ═══ ORPHANED QUEUED-RUN RECOVERY — THE NEVER-CLAIMED GAP ════════════════════
--
-- `recover_expired_generation_leases` (migration 16) recovers a worker run whose
-- lease EXPIRED. It requires `lease_token is not null`, so it cannot see a run
-- that was never claimed at all.
--
-- That is exactly the state a run reaches when the worker refuses to claim:
--
--   worker model-verification fails
--     → `runGenerationWorkerOnce` returns `unavailable` BEFORE `claimWorkerJob`
--       (src/lib/generation/worker.ts:215-262)
--         → the run stays `stage = 'queued'`, `lease_token IS NULL` forever
--           → `isRunActive()` reports it active because it is worker-dispatched
--             and has no staleness escape (src/lib/mavly/api.ts:307-315)
--               → every resume answers 409 CONFLICT
--                 → the owner has no recovery path
--
-- This migration adds the missing primitive. It is deliberately narrow:
--
--   · ONLY `stage = 'queued'` runs with NO lease are considered. A run with a
--     lease is owned by a live worker and is never touched here.
--   · ONLY `dispatch_mode = 'worker'` runs. Inline runs already have the
--     heartbeat heuristic in the user path and `interrupt_stale_runs`.
--   · A run must be genuinely idle: no lease, no claim, and every progress
--     timestamp older than the staleness bound.
--   · It never deletes a run. It converts an abandoned job into a terminal
--     `interrupted` row, which is precisely the state `resume_generation_job`
--     accepts, so the existing owner resume path works unchanged.
--   · It is SERVICE-ROLE ONLY. The owner cannot move a run's state directly;
--     the recovery is a bounded, trusted sweep, and the owner's only action
--     remains the existing authenticated resume.
--   · It does NOT settle or release credits. The run is terminal and
--     unsuccessful, so `maintain_credit_reservations` releases the hold on its
--     normal sweep. Releasing here would double-release against that sweep.
--
-- ⚠️ THE STALENESS BOUND IS GENEROUS ON PURPOSE. A worker tick is bounded at
-- 240 s and the poll interval is seconds, so a healthy worker claims a queued
-- job within one tick. 15 minutes is far beyond any legitimate claim latency and
-- is what makes "this job was never going to be claimed" a safe conclusion.
--
-- Additive and idempotent. It creates one function and changes no table, column,
-- policy, grant or existing RPC.

begin;

create or replace function public.recover_orphaned_queued_runs(
  p_limit integer default 10,
  p_stale_seconds integer default 900
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 10), 50));
  -- Never allow a bound so small that a healthy worker could be interrupted.
  v_stale interval := make_interval(
    secs => greatest(300, least(coalesce(p_stale_seconds, 900), 86400))
  );
  v_run public.project_runs;
  v_results jsonb := '[]'::jsonb;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  for v_run in
    select r.*
    from public.project_runs r
    where r.finished_at is null
      and r.dispatch_mode = 'worker'
      and r.stage = 'queued'
      -- NEVER touch a leased or claimed run: a live worker owns it.
      and r.lease_token is null
      and r.lease_expires_at is null
      and r.claimed_at is null
      -- A scheduled retry is waiting on purpose, not orphaned.
      and (r.next_attempt_at is null or r.next_attempt_at <= now())
      -- Every progress signal must be genuinely old.
      and coalesce(r.last_progress_at, r.started_at) < now() - v_stale
      and coalesce(r.heartbeat_at, r.started_at) < now() - v_stale
      and r.started_at < now() - v_stale
      -- A cancellation request is the owner's business, not this sweep's.
      and r.cancellation_requested_at is null
    order by r.started_at asc
    for update skip locked
    limit v_limit
  loop
    /**
     * ⚠️ RE-CHECK UNDER THE ROW LOCK. Between the scan and this lock a worker
     * may have claimed the job. `FOR UPDATE SKIP LOCKED` above already excludes
     * a concurrently-locked row, but the claim could have committed first; the
     * guard below is what makes that impossible to mis-handle.
     */
    if v_run.lease_token is not null
      or v_run.claimed_at is not null
      or v_run.stage is distinct from 'queued'
      or v_run.finished_at is not null then
      continue;
    end if;

    update public.project_runs r
    set status = 'error',
        stage = 'interrupted',
        finished_at = now(),
        heartbeat_at = now(),
        last_progress_at = now(),
        lease_token = null,
        lease_expires_at = null,
        claimed_at = null,
        worker_id = null,
        next_attempt_at = null,
        error_code = 'RUN_NEVER_CLAIMED',
        error_message = 'The generation worker never picked this run up. You can resume it.',
        last_error_class = 'never_claimed',
        last_error_summary = 'The run was queued but no worker claimed it before the staleness bound.'
    where r.id = v_run.id;

    insert into public.project_messages (project_id, author, message, message_type)
    values (
      v_run.project_id,
      'agent',
      'Generation was queued but never started because the worker did not pick it up. You can resume this run from the workspace.',
      'error'
    );

    v_results := v_results || jsonb_build_object(
      'runId', v_run.id,
      'projectId', v_run.project_id,
      'status', 'interrupted',
      'reason', 'never_claimed'
    );
  end loop;

  return jsonb_build_object('recovered', v_results);
end;
$$;

revoke all on function public.recover_orphaned_queued_runs(integer, integer) from public;
revoke all on function public.recover_orphaned_queued_runs(integer, integer) from anon;
revoke all on function public.recover_orphaned_queued_runs(integer, integer) from authenticated;
grant execute on function public.recover_orphaned_queued_runs(integer, integer) to service_role;

comment on function public.recover_orphaned_queued_runs(integer, integer) is
  'Service-role only. Converts a queued worker run that no worker ever claimed into a terminal interrupted run so the owner can resume it. Never touches a leased, claimed, retry-scheduled or cancelled run, and never deletes a row.';

commit;
