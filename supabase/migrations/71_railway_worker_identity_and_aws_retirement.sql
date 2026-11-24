begin;

create schema if not exists mavly_private;
revoke all on schema mavly_private from public, anon, authenticated, service_role;

create table if not exists mavly_private.generation_worker_claim_authorization (
  singleton boolean primary key default true check (singleton),
  secret_sha256 text not null check (secret_sha256 ~ '^[a-f0-9]{64}$'),
  updated_at timestamptz not null default now()
);
revoke all on table mavly_private.generation_worker_claim_authorization
  from public, anon, authenticated, service_role;

create or replace function mavly_private.assert_generation_worker_claim(
  p_claim_secret text,
  p_worker_id text
)
returns void
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_expected_hash text;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if p_worker_id is distinct from 'railway-generation-worker' then
    raise exception 'INVALID_WORKER' using errcode = '42501';
  end if;
  if p_claim_secret is null or length(btrim(p_claim_secret)) < 32 then
    raise exception 'WORKER_CLAIM_UNAUTHORIZED' using errcode = '42501';
  end if;

  select auth_row.secret_sha256
    into v_expected_hash
  from mavly_private.generation_worker_claim_authorization as auth_row
  where auth_row.singleton;

  if v_expected_hash is null then
    raise exception 'WORKER_CLAIM_NOT_CONFIGURED' using errcode = '55000';
  end if;
  if encode(sha256(convert_to(p_claim_secret, 'UTF8')), 'hex') <> v_expected_hash then
    raise exception 'WORKER_CLAIM_UNAUTHORIZED' using errcode = '42501';
  end if;
end;
$$;
revoke all on function mavly_private.assert_generation_worker_claim(text, text)
  from public, anon, authenticated, service_role;

create or replace function public.generation_worker_schema_version()
returns integer
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  select 71;
$$;

revoke all on function public.generation_worker_schema_version() from public, anon;
grant execute on function public.generation_worker_schema_version() to authenticated, service_role;

comment on function public.generation_worker_schema_version() is
  'Worker schema marker. 71 requires a private Railway claim proof and retires legacy AWS execution procedures.';

create or replace function public.enforce_railway_generation_worker_identity()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_new_claim boolean := false;
begin
  if new.worker_id is not null
     and new.worker_id is distinct from 'railway-generation-worker' then
    raise exception 'INVALID_WORKER' using errcode = '42501';
  end if;

  if new.dispatch_mode = 'worker'
     and new.finished_at is null
     and new.stage in ('validating', 'generating', 'retrying') then
    if new.worker_id is distinct from 'railway-generation-worker'
       or new.lease_token is null
       or new.lease_expires_at is null then
      raise exception 'INVALID_WORKER_LEASE' using errcode = '42501';
    end if;
    if tg_op = 'INSERT' then
      v_new_claim := true;
    else
      v_new_claim := old.lease_token is distinct from new.lease_token;
    end if;
    if v_new_claim
       and current_setting('mavly.railway_generation_claim', true) is distinct from 'authorized' then
      raise exception 'WORKER_CLAIM_UNAUTHORIZED' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

revoke all on function public.enforce_railway_generation_worker_identity() from public, anon, authenticated, service_role;
drop trigger if exists enforce_railway_generation_worker_identity on public.project_runs;
create trigger enforce_railway_generation_worker_identity
before insert or update of worker_id, stage, lease_token, lease_expires_at, dispatch_mode
on public.project_runs
for each row execute function public.enforce_railway_generation_worker_identity();

comment on trigger enforce_railway_generation_worker_identity on public.project_runs is
  'Only a proof-gated claim by the canonical Railway worker may acquire an active generation lease.';

-- Caller-supplied worker_id values do not prove which host owns an existing
-- lease. Requeue every active worker lease so no pre-migration process can
-- renew or finalize it after this boundary is installed.
update public.project_runs
set status = 'init',
    stage = 'retry_wait',
    next_attempt_at = now(),
    lease_token = null,
    lease_expires_at = null,
    worker_id = null,
    claimed_at = null,
    heartbeat_at = now(),
    last_progress_at = now(),
    retry_after_seconds = 1,
    updated_at = now()
where finished_at is null
  and dispatch_mode = 'worker'
  and stage in ('validating', 'generating', 'retrying');

create or replace function public.claim_generation_job_railway(
  p_claim_secret text,
  p_worker_id text,
  p_lease_seconds integer default 420,
  p_project_ids text[] default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform mavly_private.assert_generation_worker_claim(p_claim_secret, p_worker_id);
  perform set_config('mavly.railway_generation_claim', 'authorized', true);
  return public.claim_generation_job(p_worker_id, p_lease_seconds, p_project_ids);
end;
$$;

create or replace function public.verify_generation_worker_claim(
  p_claim_secret text,
  p_worker_id text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform mavly_private.assert_generation_worker_claim(p_claim_secret, p_worker_id);
  return true;
end;
$$;

revoke all on function public.claim_generation_job(text, integer, text[])
  from public, anon, authenticated, service_role;
revoke all on function public.claim_generation_job_railway(text, text, integer, text[])
  from public, anon, authenticated, service_role;
revoke all on function public.verify_generation_worker_claim(text, text)
  from public, anon, authenticated, service_role;
grant execute on function public.claim_generation_job_railway(text, text, integer, text[])
  to service_role;
grant execute on function public.verify_generation_worker_claim(text, text)
  to service_role;

comment on function public.claim_generation_job_railway(text, text, integer, text[]) is
  'Service-role claim boundary. Requires the operator-provisioned Railway-only claim secret and the fixed Railway worker identity.';

do $$
declare
  v_job record;
  v_unscheduled boolean;
begin
  if to_regclass('cron.job') is not null then
    for v_job in execute
      'select jobid from cron.job where command ~* ''aws_frontend_|aws-generation-worker|claim_generation_run_for_workflow|claim_generation_dispatch'''
    loop
      execute 'select cron.unschedule($1)' into v_unscheduled using v_job.jobid;
    end loop;
  end if;
end;
$$;

do $$
declare
  v_trigger_function text;
begin
  select format('%I.%I(%s)', namespace.nspname, proc.proname,
                pg_get_function_identity_arguments(proc.oid))
    into v_trigger_function
  from pg_trigger as trigger_row
  join pg_proc as proc on proc.oid = trigger_row.tgfoid
  join pg_namespace as namespace on namespace.oid = proc.pronamespace
  where trigger_row.tgrelid = 'public.project_runs'::regclass
    and trigger_row.tgname = 'project_runs_enqueue_generation_dispatch'
    and not trigger_row.tgisinternal;

  if v_trigger_function is not null then
    execute 'drop trigger project_runs_enqueue_generation_dispatch on public.project_runs';
    if not exists (
      select 1
      from pg_trigger as trigger_row
      where trigger_row.tgfoid = to_regprocedure(v_trigger_function)
        and not trigger_row.tgisinternal
    ) then
      execute format('drop function %s', v_trigger_function);
    end if;
  end if;
end;
$$;

do $$
declare
  v_routine record;
begin
  for v_routine in
    select proc.oid,
           proc.prokind,
           format('%I.%I(%s)', namespace.nspname, proc.proname,
                  pg_get_function_identity_arguments(proc.oid)) as signature
    from pg_proc as proc
    join pg_namespace as namespace on namespace.oid = proc.pronamespace
    where namespace.nspname = 'public'
      and proc.proname in ('claim_generation_run_for_workflow', 'claim_generation_dispatch')
  loop
    if v_routine.prokind = 'p' then
      execute format('drop procedure %s', v_routine.signature);
    else
      execute format('drop function %s', v_routine.signature);
    end if;
  end loop;
end;
$$;

do $$
begin
  if to_regclass('public.project_published_versions') is not null then
    execute 'drop trigger if exists guard_aws_published_version_mutations on public.project_published_versions';
  end if;
  if to_regclass('public.project_published_files') is not null then
    execute 'drop trigger if exists guard_aws_published_file_mutations on public.project_published_files';
  end if;
end;
$$;

drop function if exists public.guard_aws_published_version_mutations();
drop function if exists public.guard_aws_published_file_mutations();
drop function if exists public.aws_frontend_hosting_schema_version();
drop function if exists public.enqueue_aws_frontend_publication(text, uuid);
drop function if exists public.claim_aws_frontend_publication();
drop function if exists public.renew_aws_frontend_publication(uuid, uuid);
drop function if exists public.fail_aws_frontend_publication(uuid, uuid, text, boolean);
drop function if exists public.complete_aws_frontend_publication(uuid, uuid);
drop function if exists public.enqueue_aws_frontend_unpublish(text, timestamptz);
drop function if exists public.claim_aws_frontend_unpublish();
drop function if exists public.fail_aws_frontend_unpublish(text, uuid, boolean);
drop function if exists public.complete_aws_frontend_unpublish(text, uuid);

do $$
begin
  if to_regclass('public.aws_frontend_publications') is not null then
    execute $q$
      update public.aws_frontend_publications
      set status = 'failed',
          lease_token = null,
          lease_expires_at = null,
          error_code = 'AWS_FRONTEND_HOSTING_RETIRED',
          completed_at = coalesce(completed_at, now()),
          updated_at = now()
      where status in ('queued', 'processing', 'retry_wait')
    $q$;
    execute 'revoke insert, update, delete on public.aws_frontend_publications from public, anon, authenticated, service_role';
    execute 'grant select on public.aws_frontend_publications to service_role';
  end if;

  if to_regclass('public.aws_frontend_unpublish_jobs') is not null then
    execute $q$
      update public.aws_frontend_unpublish_jobs
      set status = 'failed',
          lease_token = null,
          lease_expires_at = null,
          error_code = 'AWS_FRONTEND_HOSTING_RETIRED',
          completed_at = coalesce(completed_at, now()),
          updated_at = now()
      where status in ('queued', 'processing', 'retry_wait')
    $q$;
    execute 'revoke insert, update, delete on public.aws_frontend_unpublish_jobs from public, anon, authenticated, service_role';
    execute 'grant select on public.aws_frontend_unpublish_jobs to service_role';
  end if;
end;
$$;

update public.project_deployments
set status = 'error',
    url = null,
    error_code = 'AWS_FRONTEND_HOSTING_RETIRED',
    error_message = 'Mavly AWS frontend hosting is retired. Mavly did not verify or remove the external AWS host; confirm its state in the AWS console.',
    updated_at = now()
where provider = 'aws'
  and status in ('queued', 'building', 'unpublishing');

create or replace function public.reject_new_aws_deployment_provider()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if new.provider = 'aws' then
    if tg_op = 'INSERT' then
      raise exception 'CUSTOMER_HOSTING_RETIRED' using errcode = '0A000';
    elsif new.provider is distinct from old.provider then
      raise exception 'CUSTOMER_HOSTING_RETIRED' using errcode = '0A000';
    end if;
  end if;
  return new;
end;
$$;

revoke all on function public.reject_new_aws_deployment_provider() from public, anon, authenticated, service_role;
drop trigger if exists reject_new_aws_deployment_provider on public.project_deployments;
create trigger reject_new_aws_deployment_provider
before insert or update of provider on public.project_deployments
for each row execute function public.reject_new_aws_deployment_provider();

comment on trigger reject_new_aws_deployment_provider on public.project_deployments is
  'Preserves historical AWS deployment rows but rejects new AWS provider selections.';

commit;
