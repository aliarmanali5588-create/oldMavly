-- ═══ 77 — INLINE PROVIDER-COST PERSISTENCE ══════════════════════════════════
--
-- WHY THIS EXISTS
--
-- `project_runs.reported_cost_usd` and `cost_known` have been worker-only since
-- migration 16: the authenticated UPDATE grant deliberately excludes them, so an
-- owner cannot forge a run's provider cost. The inline `after()` path writes the
-- terminal run row with the OWNER client, which means its own cumulative cost is
-- silently discarded — and because `provider_attempts` is kept to the newest 60
-- records, the run's cost then cannot even be reconstructed from the row.
-- Worker runs were fine (`finishRun`/`heartbeatRun` hold a lease and use the
-- service-role client); inline runs were not.
--
-- WHAT THIS FUNCTION IS
--
--   · SERVICE-ROLE ONLY, twice: `revoke`d from public/anon/authenticated AND an
--     explicit `auth.role()` guard. An owner can never call it and therefore can
--     never set a provider cost directly. No grant to `authenticated` is added,
--     so the financial-column protection of migration 16 is unchanged.
--   · OWNERSHIP-CHECKED. The caller must present the run's project and the
--     project's owner; a mismatch is `FORBIDDEN`, so a service-role caller cannot
--     write another user's run by guessing an id.
--   · CLAIM-FENCED like every other inline write: the exact `claimed_at` this
--     invocation claimed with must still be on the row. A stale `after()`
--     invocation that lost its claim cannot write cost.
--   · INLINE ONLY. A run with a live `lease_token` is owned by the worker, which
--     writes these columns itself; this function refuses with `lease_active`
--     instead of competing with it.
--   · ABSOLUTE, NOT ADDITIVE. The caller passes the run's cumulative attempt
--     count and cumulative cost, so repeating the identical call writes the same
--     value — a retry, a resume or a hand-off can never double-count. Counters
--     are monotonic: a lower attempt count than the row already holds is
--     `stale` and changes nothing.
--   · NEVER DOWNGRADES A KNOWN TOTAL. A second write for the SAME attempt count
--     that could not determine a cost keeps the known total (`kept_known`)
--     instead of replacing it with "unknown".
--
-- WHAT IT DELIBERATELY DOES NOT DO
--
--   · It writes no credits, no ledger row and no usage row. Provider cost is not
--     money charged to the customer; migration 31's credit tables are untouched.
--   · It does not touch attempt records, tokens, stage, status or any lease
--     column. `finishRun` keeps writing those through its existing path.
--   · It stores no prompt, source, credential or provider body.
--
-- APPLY AFTER 76. Additive and non-destructive: one function, one marker, no
-- column, table, policy or grant changed.

begin;

create or replace function public.record_run_provider_cost(
  p_user_id uuid,
  p_project_id text,
  p_run_id uuid,
  p_claimed_at timestamptz,
  p_attempt_count integer,
  p_reported_cost_usd numeric,
  p_cost_known boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_run public.project_runs;
  v_attempts integer;
  v_known boolean;
  v_cost numeric;
begin
  -- ① The caller must be the trusted server. The grant below already excludes
  -- every browser role; this is the second lock, in case a future grant is
  -- widened by mistake.
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  if p_user_id is null or p_project_id is null or p_run_id is null then
    raise exception 'INVALID' using errcode = '22023';
  end if;

  -- ② Ownership: the run's project must belong to the user the server claims.
  if not exists (
    select 1 from public.projects p
    where p.project_id = p_project_id and p.user_id = p_user_id
  ) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  select * into v_run
  from public.project_runs r
  where r.id = p_run_id
    and r.project_id = p_project_id
  for update;

  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  -- ③ A finished run is terminal; never rewrite its accounting afterwards.
  if v_run.finished_at is not null then
    return jsonb_build_object('status', 'finished', 'stage', v_run.stage);
  end if;

  -- ④ The worker owns a leased run and persists these columns itself.
  if v_run.lease_token is not null then
    return jsonb_build_object('status', 'lease_active');
  end if;

  -- ⑤ The exact inline claim fence, identical to `claimRun`.
  if p_claimed_at is null
     or v_run.claimed_at is null
     or v_run.claimed_at <> p_claimed_at then
    return jsonb_build_object('status', 'claim_mismatch');
  end if;

  -- ⑥ Monotonic counters. A stale invocation cannot lower the run's total.
  v_attempts := greatest(0, least(coalesce(p_attempt_count, 0), 1000000));
  if v_attempts < coalesce(v_run.attempt_count, 0) then
    return jsonb_build_object(
      'status', 'stale',
      'attemptCount', coalesce(v_run.attempt_count, 0)
    );
  end if;

  -- ⑦ Unknown stays unknown, and a known total is never replaced by unknown for
  -- the same set of attempts. No cost is ever invented.
  v_known := coalesce(p_cost_known, false)
             and p_reported_cost_usd is not null
             and p_reported_cost_usd >= 0;
  if v_known then
    v_cost := round(p_reported_cost_usd, 9);
  else
    v_cost := null;
  end if;

  if v_attempts = coalesce(v_run.attempt_count, 0)
     and coalesce(v_run.cost_known, false)
     and not v_known then
    return jsonb_build_object(
      'status', 'kept_known',
      'attemptCount', v_attempts,
      'reportedCostUsd', v_run.reported_cost_usd,
      'costKnown', true
    );
  end if;

  update public.project_runs r
  set reported_cost_usd = v_cost,
      cost_known = v_known,
      last_progress_at = now()
  where r.id = p_run_id
  returning * into v_run;

  return jsonb_build_object(
    'status', 'recorded',
    'attemptCount', v_attempts,
    'reportedCostUsd', v_run.reported_cost_usd,
    'costKnown', v_run.cost_known
  );
end;
$$;

revoke all on function public.record_run_provider_cost(uuid, text, uuid, timestamptz, integer, numeric, boolean) from public;
revoke all on function public.record_run_provider_cost(uuid, text, uuid, timestamptz, integer, numeric, boolean) from anon;
revoke all on function public.record_run_provider_cost(uuid, text, uuid, timestamptz, integer, numeric, boolean) from authenticated;
grant execute on function public.record_run_provider_cost(uuid, text, uuid, timestamptz, integer, numeric, boolean) to service_role;

comment on function public.record_run_provider_cost(
  uuid, text, uuid, timestamptz, integer, numeric, boolean
) is
  'Service-role-only, owner- and claim-fenced, absolute write of a run''s cumulative provider-reported cost. Refuses leased runs, monotonic in attempt_count, never downgrades a known total to unknown.';

-- ── Schema marker / preflight ──────────────────────────────────────────────

create or replace function public.provider_cost_schema_version()
returns integer
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  select 77;
$$;

revoke all on function public.provider_cost_schema_version() from public;
revoke all on function public.provider_cost_schema_version() from anon;
grant execute on function public.provider_cost_schema_version() to authenticated, service_role;

comment on function public.provider_cost_schema_version() is
  'Schema marker 77: inline provider-cost persistence exists. The application reports MIGRATION_REQUIRED without it instead of losing inline cost silently.';

commit;
