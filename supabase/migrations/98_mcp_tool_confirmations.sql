-- ═══ 98 — MCP TOOL CONFIRMATIONS (HUMAN APPROVAL FOR AGENT MUTATIONS) ═══════
--
-- WHY THIS EXISTS
--
-- The MCP server exposes mutating tools (write, deploy, destructive) to AI agents.
-- An agent must not be able to change a project, deploy it, or stop a runtime on
-- the strength of a session cookie alone: a session proves WHO is asking, not that
-- the human approved THIS operation with THESE arguments.
--
-- Mavly already has a human approval gate — `deployment_proposals` (migration 29)
-- with an atomic `consume_deployment_approval`. That gate is deliberately narrow:
-- `target` is constrained to ('static','fullstack') and `source_hash` is NOT NULL,
-- because it binds an approval to a deployable artifact. It cannot express an
-- arbitrary tool name or an argument hash, and widening its constraints would
-- weaken a live deployment control to serve an unrelated feature. So this
-- migration adds a SIBLING gate with the same shape and the same atomic-consume
-- discipline, and leaves migration 29's table, RPCs and constraints untouched.
--
-- WHAT AN APPROVAL IS BOUND TO
--
--   · the authenticated actor        (user_id, from auth.uid(), never a parameter)
--   · the exact project              (project_id, ownership re-checked on write)
--   · the exact tool                 (tool_name)
--   · the exact arguments            (arguments_hash, sha256 of canonical JSON)
--   · the permission scope           (scope)
--   · the target environment         (environment)
--
-- An approval authorizes ONE invocation of ONE tool with ONE argument set. Change
-- any byte of the arguments and the hash no longer matches; the consume RPC
-- refuses it. Approval is not a class of future operations.
--
-- WHAT IT DOES NOT DO
--
--   · No change to deployment_proposals, its RPCs, its constraints or its rows.
--   · No change to generation, queue, lease, credit, payment, snapshot,
--     verification, runtime, hosting or deployment behaviour.
--   · No credential is issued. This records a human decision; the MCP server still
--     derives the principal from the session on every call.
--   · No argument VALUE is stored — only its hash. A write tool's arguments can
--     contain file content or a secret; the hash supports binding and correlation
--     without persisting the payload.
--
-- Dependencies: 03 (projects), 29 (approval conventions). Apply after 97.
-- Additive and non-destructive.

begin;

-- ── 1. The confirmation table ───────────────────────────────────────────────

create table if not exists public.mcp_tool_confirmations (
  id uuid primary key default gen_random_uuid(),
  project_id text not null references public.projects (project_id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  tool_name text not null check (tool_name ~ '^mavly_[a-z0-9_]{1,80}$'),
  arguments_hash text not null check (arguments_hash ~ '^[0-9a-f]{64}$'),
  scope text not null check (scope in ('read', 'write', 'deploy', 'destructive')),
  environment text not null default 'production'
    check (environment in ('preview', 'staging', 'production')),
  impact jsonb not null default '{}'::jsonb,
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'denied', 'expired', 'consumed')),
  requested_by uuid not null references auth.users (id) on delete cascade,
  decided_by uuid references auth.users (id) on delete set null,
  decided_at timestamptz,
  consumed_at timestamptz,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint mcp_tool_confirmations_impact_check
    check (jsonb_typeof(impact) = 'object' and pg_column_size(impact) <= 8192),
  constraint mcp_tool_confirmations_expiry_check
    check (expires_at > created_at),
  constraint mcp_tool_confirmations_decided_check
    check (
      (status not in ('approved', 'denied', 'consumed'))
      or (decided_at is not null and decided_by is not null)
    ),
  constraint mcp_tool_confirmations_consumed_check
    check (status <> 'consumed' or consumed_at is not null)
);

comment on table public.mcp_tool_confirmations is
  'Human approval for one MCP tool invocation. Bound to actor, project, tool, argument hash, scope and environment. A row is not a credential; the MCP server still derives identity from the session.';

comment on column public.mcp_tool_confirmations.arguments_hash is
  'sha256 of the canonicalized tool arguments. The argument VALUES are never stored: a write tool may carry file content or a secret.';

create index if not exists mcp_tool_confirmations_project_created_idx
  on public.mcp_tool_confirmations (project_id, created_at desc);

create index if not exists mcp_tool_confirmations_pending_idx
  on public.mcp_tool_confirmations (project_id, expires_at)
  where status = 'pending';

-- ── 2. RLS: owner reads only; writes go through the RPCs ────────────────────

alter table public.mcp_tool_confirmations enable row level security;

drop policy if exists "mcp_tool_confirmations_select_own" on public.mcp_tool_confirmations;
create policy "mcp_tool_confirmations_select_own"
  on public.mcp_tool_confirmations
  for select
  to authenticated
  using (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.projects p
      where p.project_id = mcp_tool_confirmations.project_id
        and p.user_id = (select auth.uid())
    )
  );

-- ⚠️ NO authenticated INSERT/UPDATE/DELETE grant. Every write is a SECURITY
-- DEFINER RPC below that checks auth.uid() ownership itself. An owner cannot
-- forge an approval by writing the table directly.
revoke all on public.mcp_tool_confirmations from public, anon, authenticated;
grant select on public.mcp_tool_confirmations to authenticated;

-- ── 3. Request a confirmation ───────────────────────────────────────────────

create or replace function public.request_mcp_tool_confirmation(
  p_project_id text,
  p_tool_name text,
  p_arguments_hash text,
  p_scope text,
  p_environment text,
  p_impact jsonb,
  p_expires_at timestamptz
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_row public.mcp_tool_confirmations%rowtype;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.projects p
    where p.project_id = p_project_id and p.user_id = v_uid
  ) then
    raise exception 'project not found' using errcode = '42501';
  end if;
  if p_tool_name is null or p_tool_name !~ '^mavly_[a-z0-9_]{1,80}$' then
    return jsonb_build_object('ok', false, 'code', 'validation', 'error', 'Invalid tool name.');
  end if;
  if p_arguments_hash is null or p_arguments_hash !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('ok', false, 'code', 'validation', 'error', 'Invalid argument hash.');
  end if;
  if p_scope is null or p_scope not in ('read', 'write', 'deploy', 'destructive') then
    return jsonb_build_object('ok', false, 'code', 'validation', 'error', 'Invalid permission scope.');
  end if;
  if p_environment is null or p_environment not in ('preview', 'staging', 'production') then
    return jsonb_build_object('ok', false, 'code', 'validation', 'error', 'Invalid environment.');
  end if;
  if p_expires_at is null
     or p_expires_at <= now()
     or p_expires_at > now() + interval '24 hours' then
    return jsonb_build_object('ok', false, 'code', 'validation', 'error', 'Invalid confirmation expiry.');
  end if;
  if p_impact is not null and jsonb_typeof(p_impact) <> 'object' then
    return jsonb_build_object('ok', false, 'code', 'validation', 'error', 'The impact summary must be an object.');
  end if;

  insert into public.mcp_tool_confirmations (
    project_id, user_id, tool_name, arguments_hash, scope, environment,
    impact, status, requested_by, expires_at
  ) values (
    p_project_id, v_uid, p_tool_name, p_arguments_hash, p_scope, p_environment,
    coalesce(p_impact, '{}'::jsonb), 'pending', v_uid, p_expires_at
  )
  returning * into v_row;

  return jsonb_build_object('ok', true, 'confirmation', to_jsonb(v_row));
end;
$$;

revoke all on function public.request_mcp_tool_confirmation(
  text, text, text, text, text, jsonb, timestamptz
) from public, anon;
grant execute on function public.request_mcp_tool_confirmation(
  text, text, text, text, text, jsonb, timestamptz
) to authenticated;

-- ── 4. Decide a confirmation (the human act) ────────────────────────────────

create or replace function public.decide_mcp_tool_confirmation(
  p_confirmation_id uuid,
  p_approve boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_row public.mcp_tool_confirmations%rowtype;
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select c.* into v_row
    from public.mcp_tool_confirmations c
   where c.id = p_confirmation_id
     and c.user_id = v_uid
   for update;

  if v_row.id is null then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'error', 'No such confirmation exists.');
  end if;
  if v_row.status = 'consumed' or v_row.consumed_at is not null then
    return jsonb_build_object('ok', false, 'code', 'consumed', 'error', 'That confirmation was already used.');
  end if;
  if v_row.status = 'denied' then
    return jsonb_build_object('ok', false, 'code', 'denied', 'error', 'That confirmation was denied.');
  end if;
  if v_row.expires_at <= now() then
    update public.mcp_tool_confirmations set status = 'expired' where id = v_row.id;
    return jsonb_build_object('ok', false, 'code', 'expired', 'error', 'That confirmation has expired. Request a fresh one.');
  end if;
  -- ⚠️ A decision is final in the direction it was made. Re-approving an approved
  -- row is idempotent; flipping an approved row to denied is not allowed, because
  -- the operation may already be in flight.
  if v_row.status = 'approved' and v_row.decided_at is not null then
    if p_approve then
      return jsonb_build_object('ok', true, 'confirmation', to_jsonb(v_row));
    end if;
    return jsonb_build_object('ok', false, 'code', 'validation', 'error', 'That confirmation was already approved and cannot be denied.');
  end if;

  update public.mcp_tool_confirmations
     set status = case when p_approve then 'approved' else 'denied' end,
         decided_by = v_uid,
         decided_at = now()
   where id = v_row.id
  returning * into v_row;

  return jsonb_build_object('ok', true, 'confirmation', to_jsonb(v_row));
end;
$$;

revoke all on function public.decide_mcp_tool_confirmation(uuid, boolean) from public, anon;
grant execute on function public.decide_mcp_tool_confirmation(uuid, boolean) to authenticated;

-- ── 5. Consume a confirmation (the single atomic claim) ─────────────────────

/**
 * ⚠️ THE ONLY WAY AN APPROVAL BECOMES PERMISSION TO RUN.
 *
 * The MCP server has already re-derived the project, tool and argument hash from
 * the current call. This function refuses any mismatch, expiry, reuse, denial or
 * foreign project, and marks the row consumed in the same transaction. Two
 * concurrent calls cannot both consume one approval.
 *
 * A tool failure AFTER this call burns the approval by design: the human approved
 * one attempt, not a retry loop.
 */
create or replace function public.consume_mcp_tool_confirmation(
  p_confirmation_id uuid,
  p_project_id text,
  p_tool_name text,
  p_arguments_hash text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_row public.mcp_tool_confirmations%rowtype;
  v_consumed timestamptz := now();
begin
  if v_uid is null then
    raise exception 'not authenticated' using errcode = '42501';
  end if;

  select c.* into v_row
    from public.mcp_tool_confirmations c
   where c.id = p_confirmation_id
     and c.user_id = v_uid
   for update;

  if v_row.id is null then
    return jsonb_build_object('ok', false, 'code', 'not_found', 'error', 'No such confirmation exists.');
  end if;
  if v_row.project_id is distinct from p_project_id then
    return jsonb_build_object('ok', false, 'code', 'mismatch', 'error', 'That confirmation belongs to a different project.');
  end if;
  if v_row.tool_name is distinct from p_tool_name then
    return jsonb_build_object('ok', false, 'code', 'mismatch', 'error', 'That confirmation is for a different tool.');
  end if;
  if v_row.arguments_hash is distinct from p_arguments_hash then
    return jsonb_build_object('ok', false, 'code', 'mismatch', 'error', 'The arguments changed after approval. Request a fresh confirmation.');
  end if;
  if v_row.status = 'denied' then
    return jsonb_build_object('ok', false, 'code', 'denied', 'error', 'That confirmation was denied.');
  end if;
  if v_row.consumed_at is not null or v_row.status = 'consumed' then
    return jsonb_build_object('ok', false, 'code', 'consumed', 'error', 'That confirmation was already used.');
  end if;
  if v_row.status <> 'approved' or v_row.decided_at is null then
    return jsonb_build_object('ok', false, 'code', 'validation', 'error', 'That confirmation has not been approved by the project owner.');
  end if;
  if v_row.expires_at <= now() then
    update public.mcp_tool_confirmations set status = 'expired' where id = v_row.id;
    return jsonb_build_object('ok', false, 'code', 'expired', 'error', 'That confirmation has expired.');
  end if;

  update public.mcp_tool_confirmations
     set status = 'consumed', consumed_at = v_consumed
   where id = v_row.id;

  return jsonb_build_object(
    'ok', true,
    'consumedAt', v_consumed,
    'scope', v_row.scope,
    'environment', v_row.environment
  );
end;
$$;

revoke all on function public.consume_mcp_tool_confirmation(uuid, text, text, text) from public, anon;
grant execute on function public.consume_mcp_tool_confirmation(uuid, text, text, text) to authenticated;

-- ── 6. Capability marker ────────────────────────────────────────────────────

create or replace function public.mcp_confirmation_schema_version()
returns integer
language sql
stable
as $$
  select 98;
$$;

comment on function public.mcp_confirmation_schema_version() is
  'Capability marker for MCP tool confirmations. A missing function means migration 98 is not applied; the MCP server refuses mutating tools instead of degrading silently.';

revoke all on function public.mcp_confirmation_schema_version() from public, anon;
grant execute on function public.mcp_confirmation_schema_version() to authenticated, service_role;

commit;
