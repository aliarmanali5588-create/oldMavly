-- Mavly — reconcile retained workflow history from the durable run outcome.
--
-- `project_runs` is the authority for completion, failure and cancellation.
-- Reconciliation locks and reads that row before changing its 1:1 workflow
-- history, so a retry, resume or stale worker cannot invent a terminal result.
--
-- Additive. Existing workflow/task/event records and deployment approvals are
-- preserved. Apply after migration 29 and the generation-worker migrations.

begin;

create or replace function public.reconcile_generation_workflow(
  p_project_id text,
  p_run_id uuid,
  p_expected_claimed_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_role text := coalesce(auth.role(), '');
  v_uid uuid := auth.uid();
  v_run public.project_runs%rowtype;
  v_workflow public.agent_workflows%rowtype;
  v_target_state text;
  v_error_class text;
  v_finished timestamptz := now();
begin
  if v_role not in ('authenticated', 'service_role') then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  if v_role = 'authenticated' and (
    v_uid is null or not exists (
      select 1 from public.projects p
      where p.project_id = p_project_id and p.user_id = v_uid
    )
  ) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  -- The durable run is always locked before its workflow row.
  select r.* into v_run
  from public.project_runs r
  where r.id = p_run_id and r.project_id = p_project_id
  for update;

  if not found then
    return jsonb_build_object('status', 'run_not_found');
  end if;

  if p_expected_claimed_at is not null
     and v_run.claimed_at is distinct from p_expected_claimed_at then
    return jsonb_build_object('status', 'stale_attempt');
  end if;

  if v_run.finished_at is null then
    return jsonb_build_object('status', 'not_terminal');
  end if;

  if v_run.status = 'done' and v_run.stage = 'completed' then
    v_target_state := 'completed';
  elsif v_run.status = 'error' and v_run.stage = 'cancelled' then
    v_target_state := 'cancelled';
  elsif v_run.status = 'error' and v_run.stage in ('failed', 'interrupted') then
    v_target_state := 'failed';
    v_error_class := left(
      regexp_replace(
        coalesce(v_run.last_error_class, v_run.error_code, 'generation_failed'),
        '[^A-Za-z0-9._:-]',
        '_',
        'g'
      ),
      80
    );
  else
    return jsonb_build_object('status', 'inconsistent_run');
  end if;

  select w.* into v_workflow
  from public.agent_workflows w
  where w.project_id = p_project_id and w.run_id = p_run_id
  for update;

  if not found then
    return jsonb_build_object('status', 'no_workflow');
  end if;

  if v_role = 'authenticated' and v_workflow.user_id is distinct from v_uid then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  if v_workflow.state in ('completed', 'failed', 'cancelled') then
    if v_workflow.state = v_target_state then
      return jsonb_build_object(
        'status', 'already_terminal',
        'state', v_workflow.state,
        'workflowId', v_workflow.id
      );
    end if;
    return jsonb_build_object(
      'status', 'terminal_conflict',
      'state', v_workflow.state,
      'runOutcome', v_target_state,
      'workflowId', v_workflow.id
    );
  end if;

  update public.agent_workflows w
  set state = v_target_state,
      summary = case v_target_state
        when 'completed' then
          'The run completed through the unified engineering pipeline; specialist tasks remain historical.'
        when 'cancelled' then 'The durable generation run was cancelled.'
        else 'The durable generation run ended without completing.'
      end,
      error_class = case when v_target_state = 'failed' then v_error_class else null end,
      finished_at = v_finished,
      updated_at = v_finished
  where w.id = v_workflow.id
    and w.project_id = p_project_id
    and w.run_id = p_run_id
    and w.state not in ('completed', 'failed', 'cancelled')
  returning w.* into v_workflow;

  if not found then
    return jsonb_build_object('status', 'terminal_conflict');
  end if;

  if v_target_state = 'completed' then
    update public.agent_tasks t
    set status = 'skipped', finished_at = v_finished, updated_at = v_finished
    where t.workflow_id = v_workflow.id
      and t.status in ('pending', 'waiting_for_dependency', 'queued', 'running');
  elsif v_target_state = 'failed' then
    update public.agent_tasks t
    set status = 'failed', finished_at = v_finished, updated_at = v_finished
    where t.workflow_id = v_workflow.id
      and t.status in ('pending', 'waiting_for_dependency', 'queued', 'running');
  else
    update public.agent_tasks t
    set status = 'cancelled', finished_at = v_finished, updated_at = v_finished
    where t.workflow_id = v_workflow.id
      and t.status in ('pending', 'waiting_for_dependency', 'queued', 'running');
  end if;

  insert into public.agent_workflow_events (workflow_id, project_id, kind, message, data)
  values (
    v_workflow.id,
    p_project_id,
    'workflow.' || v_target_state,
    case v_target_state
      when 'completed' then 'The durable generation run completed.'
      when 'cancelled' then 'The durable generation run was cancelled.'
      else 'The durable generation run failed.'
    end,
    case when v_target_state = 'failed'
      then jsonb_build_object('errorClass', v_error_class)
      else '{}'::jsonb
    end
  );

  return jsonb_build_object(
    'status', 'reconciled',
    'state', v_target_state,
    'workflowId', v_workflow.id
  );
end;
$$;

revoke all on function public.reconcile_generation_workflow(text, uuid, timestamptz) from public, anon;
grant execute on function public.reconcile_generation_workflow(text, uuid, timestamptz)
  to authenticated, service_role;

comment on function public.reconcile_generation_workflow(text, uuid, timestamptz) is
  'Reconciles one retained workflow only from its locked, terminal project_runs row; authenticated callers are owner-checked and worker calls may provide a claim fence.';

create or replace function public.reconcile_terminal_generation_workflows(
  p_limit integer default 10
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_limit integer := greatest(1, least(coalesce(p_limit, 10), 25));
  v_candidate record;
  v_result jsonb;
  v_checked integer := 0;
  v_reconciled integer := 0;
  v_conflicts integer := 0;
  v_errors integer := 0;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  for v_candidate in
    select r.project_id, r.id
    from public.agent_workflows w
    join public.project_runs r
      on r.id = w.run_id and r.project_id = w.project_id
    where w.state not in ('completed', 'failed', 'cancelled')
      and r.finished_at is not null
    order by r.finished_at, r.id
    limit v_limit
  loop
    v_checked := v_checked + 1;
    v_result := public.reconcile_generation_workflow(
      v_candidate.project_id,
      v_candidate.id,
      null
    );

    if v_result->>'status' = 'reconciled' then
      v_reconciled := v_reconciled + 1;
    elsif v_result->>'status' not in ('already_terminal', 'no_workflow') then
      if v_result->>'status' = 'terminal_conflict' then
        v_conflicts := v_conflicts + 1;
      else
        v_errors := v_errors + 1;
      end if;
    end if;
  end loop;

  return jsonb_build_object(
    'checked', v_checked,
    'reconciled', v_reconciled,
    'conflicts', v_conflicts,
    'errors', v_errors
  );
end;
$$;

revoke all on function public.reconcile_terminal_generation_workflows(integer) from public, anon, authenticated;
grant execute on function public.reconcile_terminal_generation_workflows(integer) to service_role;

comment on function public.reconcile_terminal_generation_workflows(integer) is
  'Bounded service-role recovery of nonterminal retained workflows whose durable project_runs row is already terminal.';

-- Preserve the owner workflow-cancel entry point, but make the durable run
-- cancellation a prerequisite. Lock order remains project_runs then workflow.
create or replace function public.cancel_agent_workflow(
  p_project_id text,
  p_workflow_id uuid,
  p_summary text default 'Cancelled by the project owner.'
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_workflow public.agent_workflows%rowtype;
  v_run public.project_runs%rowtype;
  v_finished timestamptz := now();
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select w.* into v_workflow
  from public.agent_workflows w
  where w.id = p_workflow_id
    and w.project_id = p_project_id
    and w.user_id = v_uid;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'error', 'No such workflow exists.');
  end if;

  select r.* into v_run
  from public.project_runs r
  where r.id = v_workflow.run_id and r.project_id = p_project_id
  for update;

  if not found
     or v_run.finished_at is null
     or v_run.status <> 'error'
     or v_run.stage <> 'cancelled' then
    return jsonb_build_object(
      'ok', false,
      'code', 'run_not_cancelled',
      'error', 'The durable generation run must be cancelled before its workflow can be closed.'
    );
  end if;

  select w.* into v_workflow
  from public.agent_workflows w
  where w.id = p_workflow_id
    and w.project_id = p_project_id
    and w.user_id = v_uid
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'error', 'No such workflow exists.');
  end if;
  if v_workflow.state in ('completed', 'failed', 'cancelled') then
    return jsonb_build_object(
      'ok', false,
      'code', 'validation',
      'error', 'This workflow already reached a terminal state.'
    );
  end if;

  update public.agent_workflows w
  set state = 'cancelled',
      summary = left(coalesce(p_summary, 'Cancelled by the project owner.'), 500),
      finished_at = v_finished,
      updated_at = v_finished
  where w.id = v_workflow.id;

  update public.agent_tasks t
  set status = 'cancelled',
      finished_at = v_finished,
      updated_at = v_finished
  where t.workflow_id = v_workflow.id
    and t.status in ('pending', 'waiting_for_dependency', 'queued', 'running');

  insert into public.agent_workflow_events (workflow_id, project_id, kind, message)
  values (v_workflow.id, p_project_id, 'workflow.cancelled', 'The durable generation run was cancelled.');

  return jsonb_build_object('ok', true, 'workflowId', v_workflow.id);
end;
$$;

revoke all on function public.cancel_agent_workflow(text, uuid, text) from public, anon;
grant execute on function public.cancel_agent_workflow(text, uuid, text) to authenticated, service_role;

commit;
