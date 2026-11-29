-- ═══ RECOVERY CANDIDATE READ — THE MISSING OBSERVABILITY PRIMITIVE ════════════
--
-- The durable queue already has every recovery ACTION it needs:
--
--   expired lease       → recover_expired_generation_leases   (migration 16)
--   never-claimed run   → recover_orphaned_queued_runs        (migration 70)
--   failed attempt      → schedule_generation_retry           (migration 16)
--   owner resume        → resume_generation_job               (migration 16)
--   credit hold repair  → maintain_credit_reservations        (migration 31/32)
--
-- What it does NOT have is a way to ANSWER "what is stuck?". Each sweep is
-- write-only and returns only what it just changed, so an operator cannot
-- distinguish an empty queue from a stalled one, cannot count recovery backlog,
-- and cannot find the runs that need a human.
--
-- This migration adds exactly one READ function. It is deliberately read-only:
--
--   · It performs no UPDATE, no INSERT, no DELETE and no state transition.
--   · It is SERVICE-ROLE ONLY. A run's lease token, worker identity and error
--     class are operational internals; an owner reads their run through the
--     existing owner-scoped API, not through this.
--   · It returns a bounded page. `p_limit` is clamped to 1..50 so a pathological
--     backlog cannot make one worker tick expensive.
--   · It selects only UNFINISHED runs, so a terminal row is never a candidate.
--     Terminal protection is therefore enforced by the query, not only by the
--     application's decision engine.
--   · It never returns a prompt, a generated file, a provider payload or a
--     credential. The column list is explicit and contains no such column.
--
-- ⚠️ IT DOES NOT DECIDE ANYTHING. The verdict is reached in TypeScript by the
-- pure `decideRunRecovery` engine, so the policy is testable without a database
-- and there is exactly one place that defines it.
--
-- ⚠️ ORDERING IS DELIBERATE. The oldest lease expiry first, then the oldest
-- scheduled retry, then the oldest admission. A stuck run therefore reaches the
-- front of the page before a merely queued one, so a bounded scan sees the
-- backlog that actually matters.
--
-- ⚠️ ADDITIVE AND NON-DESTRUCTIVE. It creates one function and changes no table,
-- column, constraint, policy, grant or existing RPC. Applying it is safe while
-- the previous application version is deployed; without it the coordinator
-- reports `migration_required` and every existing sweep keeps working.
--
-- Apply after 16 (and 70), before relying on recovery-backlog observability.

begin;

create or replace function public.read_recovery_candidates(
  p_limit integer default 50
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 50), 50));
  v_rows jsonb;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  select coalesce(jsonb_agg(to_jsonb(c) order by c.lease_expires_at nulls last, c.id), '[]'::jsonb)
  into v_rows
  from (
    select
      r.id,
      r.project_id,
      r.stage,
      r.dispatch_mode,
      r.finished_at,
      r.lease_token,
      r.lease_expires_at,
      r.claimed_at,
      r.worker_id,
      r.heartbeat_at,
      r.last_progress_at,
      r.started_at,
      r.next_attempt_at,
      r.cancellation_requested_at,
      r.dead_lettered_at,
      r.job_attempt,
      r.max_job_attempts,
      r.error_code,
      r.last_error_class
    from public.project_runs r
    where r.finished_at is null
    order by
      r.lease_expires_at nulls last,
      r.next_attempt_at nulls last,
      r.enqueued_at nulls last,
      r.id
    limit v_limit
  ) c;

  return jsonb_build_object('candidates', v_rows, 'limit', v_limit);
end;
$$;

revoke all on function public.read_recovery_candidates(integer) from public;
revoke all on function public.read_recovery_candidates(integer) from anon;
revoke all on function public.read_recovery_candidates(integer) from authenticated;
grant execute on function public.read_recovery_candidates(integer) to service_role;

comment on function public.read_recovery_candidates(integer) is
  'Service-role only, read-only. Returns one bounded page of unfinished runs for the recovery coordinator to classify. Performs no state transition and returns no prompt, file body or credential.';

commit;
