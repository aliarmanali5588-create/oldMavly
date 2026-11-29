-- ═══ ADAPTIVE MULTI-AGENT INTELLIGENCE: DURABLE TASKS, HANDOFFS, ROUTING ══════
--
-- Why this migration exists:
--   The agent handoff contract (`src/lib/intelligence/handoff.ts`) is only
--   meaningful if it is durable. A review that lives in memory cannot be audited
--   after the request, cannot be inspected by a human resolving a blocker, and
--   disappears when a worker restarts. This migration gives the orchestration
--   layer one owner-scoped task, one append-only handoff journal per agent
--   execution, and one routing-decision row per resolved model.
--
-- Design decisions:
--   · ADDITIVE AND NON-DESTRUCTIVE. No existing table, column, policy, grant or
--     RPC is altered. Nothing here touches generation runs, worker leases,
--     credits, snapshots, verification, runtime sandboxes or hosting.
--   · OWNERSHIP IS DERIVED, NEVER SUPPLIED. `public.projects.project_id` is the
--     text primary key; every RPC re-checks `(project_id, auth.uid())` itself and
--     writes the user id from `auth.uid()`. A browser-supplied user id is never
--     accepted.
--   · READS ARE OWNER-ONLY THROUGH RLS. `authenticated` may SELECT its own rows
--     and nothing else. There is no INSERT/UPDATE/DELETE grant: every write goes
--     through a SECURITY DEFINER RPC below.
--   · NO PROMPT OR FILE BODY IS STORED. `analysis` is a bounded agent summary;
--     the handoff carries file PATHS, decisions, risks and findings. Provider
--     payloads, credentials and authorization headers are never written.
--   · UNKNOWN COST STAYS NULL. `cost_known` and `cost_usd` are constrained to
--     agree, so a caller cannot record an unknown spend as $0.
--   · NAMES ARE PREFIXED `agent_review_*` ON PURPOSE. `public.agent_tasks`
--     already exists (migration 29) as the specialist-workflow task table
--     (`workflow_id`, `task_key`, `role`, `kind`, `depends_on`, ...). A bare
--     `create table if not exists public.agent_tasks` here silently no-ops
--     against that table and the next statement fails with
--     `42703: column "plan" of relation "public.agent_tasks" does not exist`.
--     These are a different concept (one review request, not one workflow step),
--     so they get their own tables. Do not rename them back.
--   · `agent_review_tasks.user_id` is denormalised for a fast RLS predicate. It is set
--     only by `begin_agent_task` from the verified session, and the handoff rows
--     copy the owning task's `user_id` rather than trusting a parameter.
--
-- Dependencies: auth.users (Supabase), public.projects (migration 02).
-- Status: NOT applied by an agent. The human operator applies this before the
-- matching application version is deployed. Without it the intelligence API
-- answers `MIGRATION_REQUIRED` and never fabricates a task or handoff.

begin;

-- ── Tasks ────────────────────────────────────────────────────────────────────
create table if not exists public.agent_review_tasks (
  id uuid primary key default gen_random_uuid(),
  project_id text not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  objective text not null check (char_length(objective) between 1 and 4000),
  action text not null check (char_length(action) between 1 and 40),
  complexity text not null check (complexity in ('trivial', 'simple', 'moderate', 'complex')),
  risk text not null check (risk in ('low', 'medium', 'high', 'critical')),
  plan jsonb not null default '{}'::jsonb,
  status text not null default 'running' check (status in ('running', 'completed', 'blocked', 'failed')),
  verdict text check (verdict is null or char_length(verdict) between 1 and 64),
  blocker text check (blocker is null or char_length(blocker) between 1 and 200),
  rework_cycles integer not null default 0 check (rework_cycles >= 0 and rework_cycles <= 10),
  findings_count integer not null default 0 check (findings_count >= 0),
  blocking_count integer not null default 0 check (blocking_count >= 0),
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

comment on table public.agent_review_tasks is
  'One adaptive orchestration task per review request. Owner-scoped; written only through the SECURITY DEFINER RPCs in this migration.';
comment on column public.agent_review_tasks.plan is
  'The selected workflow: stage ids, agents, sequential/parallel mode and gates. Never a prompt.';

create index if not exists agent_review_tasks_project_idx
  on public.agent_review_tasks (project_id, created_at desc);
create index if not exists agent_review_tasks_user_idx
  on public.agent_review_tasks (user_id, created_at desc);

-- ── Handoffs ─────────────────────────────────────────────────────────────────
create table if not exists public.agent_review_handoffs (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null references public.agent_review_tasks (id) on delete cascade,
  project_id text not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  agent text not null check (agent in ('planner', 'architect', 'coder', 'reviewer', 'tester')),
  model_id text check (model_id is null or char_length(model_id) between 1 and 200),
  provider text check (provider is null or char_length(provider) between 1 and 64),
  routing_reason text check (routing_reason is null or char_length(routing_reason) between 1 and 200),
  cycle integer not null default 0 check (cycle >= 0 and cycle <= 10),
  status text not null check (status in ('completed', 'failed', 'blocked', 'skipped')),
  objective text not null check (char_length(objective) between 1 and 4000),
  analysis text not null default '' check (char_length(analysis) <= 12000),
  decisions jsonb not null default '[]'::jsonb,
  assumptions jsonb not null default '[]'::jsonb,
  files_inspected jsonb not null default '[]'::jsonb,
  files_changed jsonb not null default '[]'::jsonb,
  risks jsonb not null default '[]'::jsonb,
  open_questions jsonb not null default '[]'::jsonb,
  acceptance_criteria jsonb not null default '[]'::jsonb,
  recommended_next_action text check (recommended_next_action is null or char_length(recommended_next_action) <= 800),
  findings jsonb not null default '[]'::jsonb,
  confidence numeric(4, 3) not null default 0 check (confidence >= 0 and confidence <= 1),
  prompt_tokens integer not null default 0 check (prompt_tokens >= 0),
  completion_tokens integer not null default 0 check (completion_tokens >= 0),
  total_tokens integer not null default 0 check (total_tokens >= 0),
  cost_usd numeric(20, 9) check (cost_usd is null or cost_usd >= 0),
  cost_known boolean not null default false,
  started_at timestamptz not null default now(),
  completed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  -- An unknown cost is NULL, never zero; a known cost must have a value.
  constraint agent_review_handoffs_cost_consistency
    check ((cost_known and cost_usd is not null) or ((not cost_known) and cost_usd is null))
);

comment on table public.agent_review_handoffs is
  'Append-only journal of one agent execution: role, routed model, routing reason, decisions, risks, file paths, findings and usage. No prompt, file body or credential.';

create index if not exists agent_review_handoffs_task_idx
  on public.agent_review_handoffs (task_id, created_at);
create index if not exists agent_review_handoffs_project_idx
  on public.agent_review_handoffs (project_id, created_at desc);

-- ── Routing decisions ────────────────────────────────────────────────────────
create table if not exists public.agent_review_routing_decisions (
  id uuid primary key default gen_random_uuid(),
  task_id uuid not null references public.agent_review_tasks (id) on delete cascade,
  project_id text not null,
  user_id uuid not null references auth.users (id) on delete cascade,
  agent text not null check (agent in ('planner', 'architect', 'coder', 'reviewer', 'tester')),
  model_id text,
  provider text,
  reason text not null check (char_length(reason) between 1 and 200),
  required_capabilities text not null default '',
  eligible_models text not null default '',
  catalog_size integer not null default 0 check (catalog_size >= 0),
  availability text not null default 'not_checked',
  escalation text not null default 'not_needed' check (escalation in ('not_needed', 'unavailable', 'applied')),
  created_at timestamptz not null default now()
);

comment on table public.agent_review_routing_decisions is
  'Why a role received the model it did: required capability, eligible set, catalog headroom, provider availability and escalation state. Metadata only.';

create index if not exists agent_review_routing_decisions_task_idx
  on public.agent_review_routing_decisions (task_id, created_at);

-- ── RLS: owner-only reads, no direct writes ──────────────────────────────────
alter table public.agent_review_tasks enable row level security;
alter table public.agent_review_handoffs enable row level security;
alter table public.agent_review_routing_decisions enable row level security;

drop policy if exists agent_review_tasks_owner_select on public.agent_review_tasks;
create policy agent_review_tasks_owner_select on public.agent_review_tasks
  for select to authenticated
  using (
    user_id = auth.uid()
    and exists (
      select 1 from public.projects p
      where p.project_id = agent_review_tasks.project_id
        and p.user_id = auth.uid()
    )
  );

drop policy if exists agent_review_handoffs_owner_select on public.agent_review_handoffs;
create policy agent_review_handoffs_owner_select on public.agent_review_handoffs
  for select to authenticated
  using (
    user_id = auth.uid()
    and exists (
      select 1 from public.projects p
      where p.project_id = agent_review_handoffs.project_id
        and p.user_id = auth.uid()
    )
  );

drop policy if exists agent_review_routing_decisions_owner_select on public.agent_review_routing_decisions;
create policy agent_review_routing_decisions_owner_select on public.agent_review_routing_decisions
  for select to authenticated
  using (
    user_id = auth.uid()
    and exists (
      select 1 from public.projects p
      where p.project_id = agent_review_routing_decisions.project_id
        and p.user_id = auth.uid()
    )
  );

revoke all on table public.agent_review_tasks from anon, authenticated;
revoke all on table public.agent_review_handoffs from anon, authenticated;
revoke all on table public.agent_review_routing_decisions from anon, authenticated;

grant select on table public.agent_review_tasks to authenticated;
grant select on table public.agent_review_handoffs to authenticated;
grant select on table public.agent_review_routing_decisions to authenticated;

grant all on table public.agent_review_tasks to service_role;
grant all on table public.agent_review_handoffs to service_role;
grant all on table public.agent_review_routing_decisions to service_role;

-- ── RPC: begin a task (owner-checked) ────────────────────────────────────────
create or replace function public.begin_agent_task(
  p_project_id text,
  p_objective text,
  p_action text,
  p_complexity text,
  p_risk text,
  p_plan jsonb default '{}'::jsonb
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_id uuid;
begin
  if v_user is null then
    raise exception 'AUTH_REQUIRED' using errcode = '42501';
  end if;
  if p_project_id is null or btrim(p_project_id) = '' then
    raise exception 'PROJECT_REQUIRED' using errcode = '22023';
  end if;
  if p_objective is null or btrim(p_objective) = '' then
    raise exception 'OBJECTIVE_REQUIRED' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.projects p
    where p.project_id = p_project_id and p.user_id = v_user
  ) then
    raise exception 'PROJECT_NOT_OWNED' using errcode = '42501';
  end if;

  insert into public.agent_review_tasks (
    project_id, user_id, objective, action, complexity, risk, plan
  ) values (
    p_project_id,
    v_user,
    left(p_objective, 4000),
    left(p_action, 40),
    p_complexity,
    p_risk,
    coalesce(p_plan, '{}'::jsonb)
  )
  returning id into v_id;

  return v_id;
end;
$$;

comment on function public.begin_agent_task is
  'Creates one orchestration task for a project the caller owns. The user id comes from auth.uid(), never from the caller.';

-- ── RPC: record one handoff (owner-checked, task-scoped) ────────────────────
create or replace function public.record_agent_handoff(
  p_task_id uuid,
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
  v_user uuid := auth.uid();
  v_task public.agent_review_tasks;
  v_id uuid;
begin
  if v_user is null then
    raise exception 'AUTH_REQUIRED' using errcode = '42501';
  end if;

  select * into v_task from public.agent_review_tasks
  where id = p_task_id and user_id = v_user
  for update;

  if v_task.id is null then
    raise exception 'TASK_NOT_FOUND' using errcode = '42501';
  end if;

  insert into public.agent_review_handoffs (
    task_id, project_id, user_id, agent, model_id, provider, routing_reason, cycle,
    status, objective, analysis, decisions, assumptions, files_inspected, files_changed,
    risks, open_questions, acceptance_criteria, recommended_next_action, findings,
    confidence, prompt_tokens, completion_tokens, total_tokens, cost_usd, cost_known,
    started_at, completed_at
  ) values (
    v_task.id,
    v_task.project_id,
    v_task.user_id,
    p_agent,
    nullif(p_model_id, ''),
    nullif(p_provider, ''),
    nullif(p_routing_reason, ''),
    greatest(0, least(10, coalesce(p_cycle, 0))),
    p_status,
    left(p_objective, 4000),
    left(coalesce(p_analysis, ''), 12000),
    coalesce(p_decisions, '[]'::jsonb),
    coalesce(p_assumptions, '[]'::jsonb),
    coalesce(p_files_inspected, '[]'::jsonb),
    coalesce(p_files_changed, '[]'::jsonb),
    coalesce(p_risks, '[]'::jsonb),
    coalesce(p_open_questions, '[]'::jsonb),
    coalesce(p_acceptance_criteria, '[]'::jsonb),
    nullif(left(coalesce(p_recommended_next_action, ''), 800), ''),
    coalesce(p_findings, '[]'::jsonb),
    greatest(0, least(1, coalesce(p_confidence, 0))),
    greatest(0, coalesce(p_prompt_tokens, 0)),
    greatest(0, coalesce(p_completion_tokens, 0)),
    greatest(0, coalesce(p_total_tokens, 0)),
    case when coalesce(p_cost_known, false) then greatest(0, coalesce(p_cost_usd, 0)) else null end,
    coalesce(p_cost_known, false),
    coalesce(p_started_at, now()),
    coalesce(p_completed_at, now())
  )
  returning id into v_id;

  return v_id;
end;
$$;

comment on function public.record_agent_handoff is
  'Appends one agent handoff to a task the caller owns. Copies the owning task project/user; never trusts a supplied owner. An unknown cost is stored as NULL.';

-- ── RPC: record one routing decision (owner-checked, task-scoped) ───────────
create or replace function public.record_agent_routing_decision(
  p_task_id uuid,
  p_agent text,
  p_model_id text,
  p_provider text,
  p_reason text,
  p_required_capabilities text,
  p_eligible_models text,
  p_catalog_size integer,
  p_availability text,
  p_escalation text
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_task public.agent_review_tasks;
  v_id uuid;
begin
  if v_user is null then
    raise exception 'AUTH_REQUIRED' using errcode = '42501';
  end if;

  select * into v_task from public.agent_review_tasks
  where id = p_task_id and user_id = v_user;

  if v_task.id is null then
    raise exception 'TASK_NOT_FOUND' using errcode = '42501';
  end if;

  insert into public.agent_review_routing_decisions (
    task_id, project_id, user_id, agent, model_id, provider, reason,
    required_capabilities, eligible_models, catalog_size, availability, escalation
  ) values (
    v_task.id,
    v_task.project_id,
    v_task.user_id,
    p_agent,
    nullif(p_model_id, ''),
    nullif(p_provider, ''),
    left(coalesce(p_reason, 'unspecified'), 200),
    left(coalesce(p_required_capabilities, ''), 400),
    left(coalesce(p_eligible_models, ''), 800),
    greatest(0, coalesce(p_catalog_size, 0)),
    left(coalesce(p_availability, 'not_checked'), 40),
    case
      when p_escalation in ('not_needed', 'unavailable', 'applied') then p_escalation
      else 'not_needed'
    end
  )
  returning id into v_id;

  return v_id;
end;
$$;

comment on function public.record_agent_routing_decision is
  'Persists why one role resolved to one model: capability requirement, eligible set, catalog size, availability and escalation state.';

-- ── RPC: complete a task (owner-checked, idempotent per terminal state) ────
create or replace function public.complete_agent_task(
  p_task_id uuid,
  p_status text,
  p_verdict text,
  p_rework_cycles integer,
  p_blocker text,
  p_findings_count integer,
  p_blocking_count integer
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_task public.agent_review_tasks;
begin
  if v_user is null then
    raise exception 'AUTH_REQUIRED' using errcode = '42501';
  end if;
  if p_status not in ('completed', 'blocked', 'failed') then
    raise exception 'INVALID_TERMINAL_STATUS' using errcode = '22023';
  end if;

  select * into v_task from public.agent_review_tasks
  where id = p_task_id and user_id = v_user
  for update;

  if v_task.id is null then
    raise exception 'TASK_NOT_FOUND' using errcode = '42501';
  end if;

  /**
   * A terminal task is not silently reopened by a late or duplicated call. The
   * first terminal write wins; a replay reports the original verdict.
   */
  if v_task.status <> 'running' then
    return v_task.id;
  end if;

  update public.agent_review_tasks
  set
    status = p_status,
    verdict = nullif(left(coalesce(p_verdict, ''), 64), ''),
    blocker = nullif(left(coalesce(p_blocker, ''), 200), ''),
    rework_cycles = greatest(0, least(10, coalesce(p_rework_cycles, 0))),
    findings_count = greatest(0, coalesce(p_findings_count, 0)),
    blocking_count = greatest(0, coalesce(p_blocking_count, 0)),
    completed_at = now()
  where id = v_task.id;

  return v_task.id;
end;
$$;

comment on function public.complete_agent_task is
  'Writes the terminal verdict of an owned task exactly once. A replay of an already-terminal task is a no-op and never reopens it.';

-- ── Execute grants ──────────────────────────────────────────────────────────
revoke all on function public.begin_agent_task(text, text, text, text, text, jsonb) from public, anon;
revoke all on function public.record_agent_handoff(
  uuid, text, text, text, text, integer, text, text, text,
  jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, text, jsonb, numeric,
  integer, integer, integer, numeric, boolean, timestamptz, timestamptz
) from public, anon;
revoke all on function public.record_agent_routing_decision(
  uuid, text, text, text, text, text, text, integer, text, text
) from public, anon;
revoke all on function public.complete_agent_task(
  uuid, text, text, integer, text, integer, integer
) from public, anon;

grant execute on function public.begin_agent_task(text, text, text, text, text, jsonb) to authenticated, service_role;
grant execute on function public.record_agent_handoff(
  uuid, text, text, text, text, integer, text, text, text,
  jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, jsonb, text, jsonb, numeric,
  integer, integer, integer, numeric, boolean, timestamptz, timestamptz
) to authenticated, service_role;
grant execute on function public.record_agent_routing_decision(
  uuid, text, text, text, text, text, text, integer, text, text
) to authenticated, service_role;
grant execute on function public.complete_agent_task(
  uuid, text, text, integer, text, integer, integer
) to authenticated, service_role;

commit;
