-- Durable, cascade-safe cleanup for E2B live runtime sandboxes.
--
-- The cleanup queue intentionally has no foreign keys to projects or runtime
-- sessions. A provider sandbox id must survive either row being deleted.
-- Runtime creation, generation, credits and deployment are unchanged.

begin;

create table if not exists public.runtime_sandbox_cleanup_jobs (
  id uuid primary key default gen_random_uuid(),
  sandbox_id text not null unique
    check (sandbox_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  project_id text not null,
  runtime_sandbox_id uuid,
  reason text not null default 'owner_stop'
    check (reason in (
      'owner_stop',
      'start_failed',
      'expired',
      'project_deleted',
      'legacy_reconcile'
    )),
  status text not null default 'pending'
    check (status in ('pending', 'processing', 'completed')),
  attempts integer not null default 0 check (attempts >= 0),
  next_attempt_at timestamptz not null default now(),
  lease_token uuid,
  lease_expires_at timestamptz,
  last_error_code text
    check (last_error_code is null or last_error_code in (
      'not_configured',
      'not_found',
      'timeout',
      'rate_limited',
      'invalid_input',
      'provider_error'
    )),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  constraint runtime_sandbox_cleanup_lease_consistent check (
    (status = 'processing' and lease_token is not null and lease_expires_at is not null)
    or (status <> 'processing' and lease_token is null and lease_expires_at is null)
  ),
  constraint runtime_sandbox_cleanup_completion_consistent check (
    (status = 'completed' and completed_at is not null)
    or (status <> 'completed' and completed_at is null)
  )
);

comment on table public.runtime_sandbox_cleanup_jobs is
  'Durable E2B sandbox termination outbox. It deliberately survives project and runtime-row cascades.';

create index if not exists runtime_sandbox_cleanup_ready_idx
  on public.runtime_sandbox_cleanup_jobs (next_attempt_at, created_at)
  where status = 'pending';

create index if not exists runtime_sandbox_cleanup_lease_idx
  on public.runtime_sandbox_cleanup_jobs (lease_expires_at)
  where status = 'processing';

alter table public.runtime_sandbox_cleanup_jobs enable row level security;
revoke all on table public.runtime_sandbox_cleanup_jobs from public, anon, authenticated;
grant select, insert, update, delete on table public.runtime_sandbox_cleanup_jobs to service_role;

-- Reconcile terminal rows written before cleanup was durable. Destruction is
-- idempotent, and a provider-side "not found" is treated as confirmed cleanup.
insert into public.runtime_sandbox_cleanup_jobs (
  sandbox_id, project_id, runtime_sandbox_id, reason
)
select provider_sandbox_id, project_id, id, 'legacy_reconcile'
from public.project_runtime_sandboxes
where provider_sandbox_id is not null
  and state in ('stopped', 'expired', 'failed')
on conflict (sandbox_id) do nothing;

create or replace function public.enqueue_runtime_sandbox_cleanup_internal(
  p_sandbox_id text,
  p_project_id text,
  p_runtime_sandbox_id uuid,
  p_reason text
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  if p_sandbox_id is null or p_sandbox_id !~ '^[A-Za-z0-9_-]{1,128}$' then
    return null;
  end if;

  insert into public.runtime_sandbox_cleanup_jobs (
    sandbox_id, project_id, runtime_sandbox_id, reason
  ) values (
    p_sandbox_id,
    p_project_id,
    p_runtime_sandbox_id,
    case
      when p_reason in ('owner_stop', 'start_failed', 'expired', 'project_deleted', 'legacy_reconcile')
        then p_reason
      else 'owner_stop'
    end
  )
  on conflict (sandbox_id) do update
    set updated_at = now()
    where public.runtime_sandbox_cleanup_jobs.status <> 'completed'
  returning id into v_id;

  if v_id is null then
    select id into v_id
    from public.runtime_sandbox_cleanup_jobs
    where sandbox_id = p_sandbox_id;
  end if;
  return v_id;
end;
$$;

revoke all on function public.enqueue_runtime_sandbox_cleanup_internal(text, text, uuid, text) from public, anon, authenticated;

create or replace function public.enqueue_runtime_sandbox_cleanup(p_runtime_sandbox_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.project_runtime_sandboxes;
  v_job_id uuid;
begin
  select * into v_row
  from public.project_runtime_sandboxes
  where id = p_runtime_sandbox_id;

  if v_row.id is null then
    return null;
  end if;
  if not public.runtime_sandbox_caller_owns_project(v_row.project_id) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;
  if v_row.provider_sandbox_id is null then
    return null;
  end if;

  v_job_id := public.enqueue_runtime_sandbox_cleanup_internal(
    v_row.provider_sandbox_id,
    v_row.project_id,
    v_row.id,
    'owner_stop'
  );
  return jsonb_build_object('id', v_job_id, 'sandboxId', v_row.provider_sandbox_id);
end;
$$;

create or replace function public.capture_runtime_sandbox_cleanup_before_delete()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if old.provider_sandbox_id is not null then
    perform public.enqueue_runtime_sandbox_cleanup_internal(
      old.provider_sandbox_id,
      old.project_id,
      old.id,
      'project_deleted'
    );
  end if;
  return old;
end;
$$;

drop trigger if exists project_runtime_sandboxes_cleanup_before_delete
  on public.project_runtime_sandboxes;
create trigger project_runtime_sandboxes_cleanup_before_delete
before delete on public.project_runtime_sandboxes
for each row execute function public.capture_runtime_sandbox_cleanup_before_delete();

revoke all on function public.capture_runtime_sandbox_cleanup_before_delete() from public, anon, authenticated;

create or replace function public.capture_stopped_runtime_sandbox_requires_provider_cleanup()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if (new.state is distinct from old.state
      or new.provider_sandbox_id is distinct from old.provider_sandbox_id)
     and new.state in ('stopping', 'expired', 'failed')
     and coalesce(new.provider_sandbox_id, old.provider_sandbox_id) is not null then
    perform public.enqueue_runtime_sandbox_cleanup_internal(
      coalesce(new.provider_sandbox_id, old.provider_sandbox_id),
      new.project_id,
      new.id,
      case
        when new.state = 'failed' then 'start_failed'
        when new.state = 'expired' then 'expired'
        else 'owner_stop'
      end
    );
  end if;

  if new.provider_sandbox_id is distinct from old.provider_sandbox_id
     and old.state in ('stopping', 'stopped', 'expired', 'failed')
     and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'RUNTIME_CLEANUP_PENDING' using errcode = '42501';
  end if;

  if new.state = 'stopped'
     and old.state <> 'stopped'
     and coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'RUNTIME_CLEANUP_CONFIRMATION_REQUIRED' using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists runtime_sandbox_stopped_requires_provider_cleanup
  on public.project_runtime_sandboxes;
create trigger runtime_sandbox_stopped_requires_provider_cleanup
before update of state, provider_sandbox_id on public.project_runtime_sandboxes
for each row execute function public.capture_stopped_runtime_sandbox_requires_provider_cleanup();

revoke all on function public.capture_stopped_runtime_sandbox_requires_provider_cleanup() from public, anon, authenticated;

create or replace function public.record_runtime_sandbox_cleanup(
  p_runtime_sandbox_id uuid,
  p_sandbox_id text,
  p_project_id text,
  p_owner_user_id uuid,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.project_runtime_sandboxes;
  v_job_id uuid;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'SERVICE_ROLE_REQUIRED' using errcode = '42501';
  end if;
  if p_owner_user_id is null then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;
  if p_sandbox_id is null or p_sandbox_id !~ '^[A-Za-z0-9_-]{1,128}$' then
    raise exception 'RUNTIME_SANDBOX_ID_INVALID' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.projects p
    where p.project_id = p_project_id
    and p.user_id = p_owner_user_id
  ) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;

  select * into v_row
  from public.project_runtime_sandboxes
  where id = p_runtime_sandbox_id
  for update;

  if v_row.id is not null then
    if v_row.project_id <> p_project_id then
      raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
    end if;
    if v_row.provider_sandbox_id is not null
       and v_row.provider_sandbox_id <> p_sandbox_id then
      raise exception 'RUNTIME_SANDBOX_ID_CONFLICT' using errcode = '22023';
    end if;
    update public.project_runtime_sandboxes
    set provider_sandbox_id = p_sandbox_id,
        diagnostics = diagnostics || jsonb_build_object('cleanupIncomplete', true),
        updated_at = now()
    where id = p_runtime_sandbox_id
      and provider_sandbox_id is null;
  end if;

  v_job_id := public.enqueue_runtime_sandbox_cleanup_internal(
    p_sandbox_id,
    p_project_id,
    p_runtime_sandbox_id,
    p_reason
  );
  return jsonb_build_object('id', v_job_id, 'sandboxId', p_sandbox_id);
end;
$$;

create or replace function public.stop_runtime_sandbox(p_project_id text, p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.project_runtime_sandboxes;
begin
  if not public.runtime_sandbox_caller_owns_project(p_project_id) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;

  select * into v_row
  from public.project_runtime_sandboxes s
  where s.id = p_id and s.project_id = p_project_id;

  if v_row.id is null then
    return null;
  end if;

  if v_row.provider_sandbox_id is not null then
    perform public.enqueue_runtime_sandbox_cleanup_internal(
      v_row.provider_sandbox_id,
      v_row.project_id,
      v_row.id,
      'owner_stop'
    );
  end if;

  if v_row.state in ('stopped', 'expired', 'failed') then
    return public.runtime_sandbox_json(v_row);
  end if;

  update public.project_runtime_sandboxes
  set state = 'stopping',
      updated_at = now(),
      last_activity_at = now()
  where id = p_id
  returning * into v_row;

  return public.runtime_sandbox_json(v_row);
end;
$$;

comment on function public.stop_runtime_sandbox(text, uuid) is
  'Owner stop records a durable E2B cleanup job and stopping intent; only confirmed provider cleanup may finalize stopped.';

create or replace function public.expire_runtime_sandboxes(p_limit integer default 20)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_rows jsonb;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'SERVICE_ROLE_REQUIRED' using errcode = '42501';
  end if;

  with picked as materialized (
    select s.id, s.project_id, s.provider_sandbox_id
    from public.project_runtime_sandboxes s
    where s.state in ('provisioning', 'syncing', 'installing', 'starting', 'ready', 'stopping')
      and s.expires_at < now()
    order by s.expires_at asc
    limit least(50, greatest(1, coalesce(p_limit, 20)))
    for update skip locked
  ),
  queued as (
    insert into public.runtime_sandbox_cleanup_jobs (
      sandbox_id, project_id, runtime_sandbox_id, reason
    )
    select p.provider_sandbox_id, p.project_id, p.id, 'expired'
    from picked p
    where p.provider_sandbox_id is not null
    on conflict (sandbox_id) do nothing
  ),
  expired as (
    update public.project_runtime_sandboxes s
    set state = 'expired',
        failure_code = coalesce(s.failure_code, 'EXPIRED'),
        failure_reason = coalesce(s.failure_reason, 'The sandbox reached its lifetime or idle limit.'),
        updated_at = now(),
        stopped_at = coalesce(s.stopped_at, now())
    from picked p
    where s.id = p.id
    returning s.*
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', e.id,
    'projectId', e.project_id,
    'sandboxId', e.provider_sandbox_id
  )), '[]'::jsonb)
  into v_rows
  from expired e;

  -- Recover cleanupPending rows created by an old deployment or a transient
  -- enqueue failure, without changing their terminal failure state.
  insert into public.runtime_sandbox_cleanup_jobs (
    sandbox_id, project_id, runtime_sandbox_id, reason
  )
  select s.provider_sandbox_id, s.project_id, s.id, 'start_failed'
  from public.project_runtime_sandboxes s
  where s.provider_sandbox_id is not null
    and s.state in ('failed', 'expired')
    and s.diagnostics ->> 'cleanupIncomplete' = 'true'
  on conflict (sandbox_id) do nothing;

  return v_rows;
end;
$$;

create or replace function public.claim_runtime_sandbox_cleanup_jobs(p_limit integer default 5)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_rows jsonb;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'SERVICE_ROLE_REQUIRED' using errcode = '42501';
  end if;

  with picked as (
    select j.id
    from public.runtime_sandbox_cleanup_jobs j
    where (j.status = 'pending' and j.next_attempt_at <= now())
       or (j.status = 'processing' and j.lease_expires_at < now())
    order by j.next_attempt_at asc, j.created_at asc
    limit least(5, greatest(1, coalesce(p_limit, 5)))
    for update skip locked
  ),
  claimed as (
    update public.runtime_sandbox_cleanup_jobs j
    set status = 'processing',
        attempts = j.attempts + 1,
        lease_token = gen_random_uuid(),
        lease_expires_at = now() + interval '5 minutes',
        updated_at = now()
    from picked p
    where j.id = p.id
    returning j.id, j.sandbox_id, j.project_id, j.runtime_sandbox_id, j.lease_token
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id,
    'sandboxId', c.sandbox_id,
    'projectId', c.project_id,
    'runtimeSandboxId', c.runtime_sandbox_id,
    'claimToken', c.lease_token
  )), '[]'::jsonb)
  into v_rows
  from claimed c;

  return v_rows;
end;
$$;

create or replace function public.retry_runtime_sandbox_cleanup_job(
  p_id uuid,
  p_claim_token uuid,
  p_error_code text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_attempts integer;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'SERVICE_ROLE_REQUIRED' using errcode = '42501';
  end if;

  update public.runtime_sandbox_cleanup_jobs j
  set status = 'pending',
      next_attempt_at = now() + make_interval(secs =>
        least(900, 15 * (2 ^ least(greatest(j.attempts - 1, 0), 6))::integer)
      ),
      lease_token = null,
      lease_expires_at = null,
      last_error_code = case
        when p_error_code in ('not_configured', 'not_found', 'timeout', 'rate_limited', 'invalid_input', 'provider_error')
          then p_error_code
        else 'provider_error'
      end,
      updated_at = now()
  where j.id = p_id
    and j.status = 'processing'
    and j.lease_token = p_claim_token
  returning j.attempts into v_attempts;

  return found;
end;
$$;

create or replace function public.complete_runtime_sandbox_cleanup_job(
  p_id uuid,
  p_claim_token uuid default null,
  p_owner_user_id uuid default null
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_job public.runtime_sandbox_cleanup_jobs;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'SERVICE_ROLE_REQUIRED' using errcode = '42501';
  end if;

  select * into v_job
  from public.runtime_sandbox_cleanup_jobs
  where id = p_id
  for update;

  if v_job.id is null or v_job.status = 'completed' then
    return v_job.id is not null;
  end if;

  if p_claim_token is not null then
    if v_job.status <> 'processing' or v_job.lease_token <> p_claim_token then
      return false;
    end if;
  elsif p_owner_user_id is null or not exists (
    select 1
    from public.projects p
    where p.project_id = v_job.project_id
      and p.user_id = p_owner_user_id
  ) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;

  update public.runtime_sandbox_cleanup_jobs
  set status = 'completed',
      lease_token = null,
      lease_expires_at = null,
      last_error_code = null,
      completed_at = now(),
      updated_at = now()
  where id = p_id;

  update public.project_runtime_sandboxes
  set state = 'stopped',
      diagnostics = diagnostics || jsonb_build_object(
        'cleanupIncomplete', false,
        'cleanupConfirmedAt', now()
      ),
      updated_at = now(),
      last_activity_at = now(),
      stopped_at = coalesce(stopped_at, now())
  where id = v_job.runtime_sandbox_id
    and provider_sandbox_id = v_job.sandbox_id
    and state = 'stopping';

  update public.project_runtime_sandboxes
  set diagnostics = diagnostics || jsonb_build_object(
        'cleanupIncomplete', false,
        'cleanupConfirmedAt', now()
      ),
      updated_at = now()
  where id = v_job.runtime_sandbox_id
    and provider_sandbox_id = v_job.sandbox_id
    and state <> 'stopping';

  return true;
end;
$$;

revoke all on function public.enqueue_runtime_sandbox_cleanup(uuid) from public, anon;
revoke all on function public.claim_runtime_sandbox_cleanup_jobs(integer) from public, anon, authenticated;
revoke all on function public.retry_runtime_sandbox_cleanup_job(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.complete_runtime_sandbox_cleanup_job(uuid, uuid, uuid) from public, anon, authenticated;
revoke all on function public.record_runtime_sandbox_cleanup(uuid, text, text, uuid, text) from public, anon, authenticated;

grant execute on function public.enqueue_runtime_sandbox_cleanup(uuid) to authenticated, service_role;
grant execute on function public.claim_runtime_sandbox_cleanup_jobs(integer) to service_role;
grant execute on function public.retry_runtime_sandbox_cleanup_job(uuid, uuid, text) to service_role;
grant execute on function public.complete_runtime_sandbox_cleanup_job(uuid, uuid, uuid) to service_role;
grant execute on function public.record_runtime_sandbox_cleanup(uuid, text, text, uuid, text) to service_role;

create or replace function public.runtime_sandbox_schema_version()
returns integer
language sql
stable
as $$ select 58 $$;

comment on function public.runtime_sandbox_schema_version() is
  'Schema marker 58: durable, cascade-safe E2B runtime cleanup.';

commit;
