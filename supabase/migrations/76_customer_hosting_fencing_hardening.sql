-- Forward-only hardening for Railway customer hosting. Apply after 75.
--
-- Migration 72 established the durable attempt lifecycle. This migration does
-- NOT rewrite it. It closes three concrete gaps found by static inspection:
--
--   1. an owner-supplied attempt hostname could become the public URL written by
--      `apply_hosting_attempt_result`; the database now requires the same
--      server-derived `<project_id>.mavly.xyz` hostname used by the service;
--   2. reopening a failed (or, for a rollback, ready) attempt retained stale
--      deployment/DNS/TLS/health evidence, so an old deployment could be promoted
--      for a new attempt;
--   3. `apply_hosting_attempt_result` advanced the attempt before checking that
--      the current Railway deployment mapping existed, so a fenced attempt could
--      succeed without a mapping write.
--
-- Additive and non-destructive: it replaces only the three named functions, adds
-- one hostname guard trigger, and advances the hosting schema marker to 76. No
-- provider call, DNS mutation or data deletion is performed here.

create or replace function mavly_private.enforce_hosting_attempt_hostname()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.hostname is not null
     and new.hostname <> lower(new.project_id) || '.mavly.xyz' then
    raise exception 'hosting hostname must be derived from the project id'
      using errcode = '23514';
  end if;
  return new;
end;
$$;

revoke all on function mavly_private.enforce_hosting_attempt_hostname()
  from public, anon, authenticated, service_role;

drop trigger if exists hosting_attempt_derived_hostname
  on public.hosting_deployment_attempts;
create trigger hosting_attempt_derived_hostname
  before insert or update of hostname, project_id
  on public.hosting_deployment_attempts
  for each row execute function mavly_private.enforce_hosting_attempt_hostname();

-- A retry is a NEW attempt on the same immutable commit. Deployment identity,
-- domain identity and every provider/h/network fact from the failed attempt must
-- be discarded so the worker cannot promote stale evidence to `ready`.
create or replace function public.reopen_hosting_attempt(
  p_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_row public.hosting_deployment_attempts%rowtype;
  v_updated integer;
begin
  if v_uid is null then
    raise exception 'authentication required' using errcode = '42501';
  end if;

  select * into v_row
    from public.hosting_deployment_attempts a
   where a.id = p_id;

  if not found then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;
  if not exists (
    select 1 from public.projects p
     where p.project_id = v_row.project_id and p.user_id = v_uid
  ) then
    raise exception 'project not found' using errcode = '42501';
  end if;

  update public.hosting_deployment_attempts a
     set lifecycle = 'queued',
         attempt = a.attempt + 1,
         retry_count = 0,
         error_code = null,
         error_summary = null,
         finished_at = null,
         next_retry_at = now(),
         lease_owner = null,
         lease_expires_at = null,
         started_at = now(),
         updated_at = now(),
         -- Stale provider evidence must never survive a retry. The publish path
         -- will checkpoint fresh ids; the worker refuses to invent them.
         railway_deployment_id = null,
         custom_domain_id = null,
         dns_status = null,
         certificate_status = null,
         health_status = null
   -- A rollback reuses the commit of an earlier successful attempt. Allowing that
   -- terminal `ready` row to be reopened is what makes the rollback durable; every
   -- stale provider fact is cleared below and the worker must re-prove readiness.
   where a.id = p_id
     and a.lifecycle in ('failed', 'cancelled', 'ready')
     and a.attempt < 1000;

  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

revoke all on function public.reopen_hosting_attempt(uuid) from public, anon;
grant execute on function public.reopen_hosting_attempt(uuid)
  to authenticated, service_role;

-- One fenced write: lock the current mapping BEFORE advancing the attempt, then
-- write both rows in the same transaction. If the mapping is missing or is not a
-- Railway deployment, the attempt is not advanced and the worker gets `false`.
create or replace function public.apply_hosting_attempt_result(
  p_attempt_id uuid,
  p_worker_id text,
  p_lifecycle text,
  p_fields jsonb default '{}'::jsonb
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_worker text := trim(p_worker_id);
  v_lifecycle text := trim(p_lifecycle);
  v_row public.hosting_deployment_attempts%rowtype;
  v_hostname text;
  v_current_id uuid;
  v_advanced boolean;
  v_target_status text;
  v_domain_status text;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception 'service role required' using errcode = '42501';
  end if;
  if v_worker is distinct from 'railway-generation-worker' then
    raise exception 'INVALID_WORKER' using errcode = '42501';
  end if;

  -- The database enforces the same `ready` evidence rule as the reconciler:
  -- Railway DNS VALID, certificate ISSUED and a successful Mavly HTTPS probe.
  if v_lifecycle = 'ready' and (
       lower(coalesce(p_fields->>'dns_status', '')) <> 'valid'
    or upper(coalesce(p_fields->>'certificate_status', '')) <> 'ISSUED'
    or lower(coalesce(p_fields->>'health_status', '')) <> 'ok'
  ) then
    raise exception 'READY_REQUIRES_PROVIDER_EVIDENCE' using errcode = '23514';
  end if;

  select * into v_row
    from public.hosting_deployment_attempts a
   where a.id = p_attempt_id;
  if not found then
    return false;
  end if;

  -- Even a historical row with a non-derived hostname must never mint a URL.
  v_hostname := lower(v_row.project_id) || '.mavly.xyz';
  if v_row.hostname is not null and v_row.hostname <> v_hostname then
    raise exception 'invalid hosting attempt hostname' using errcode = '23514';
  end if;

  -- A superseded attempt must not overwrite the mapping for a newer commit.
  select a.id
    into v_current_id
    from public.hosting_deployment_attempts a
   where a.project_id = v_row.project_id
   order by a.started_at desc, a.created_at desc, a.id desc
   limit 1;
  if v_current_id is distinct from p_attempt_id then
    return false;
  end if;

  -- Lock the mapping first. A missing mapping now refuses the whole operation
  -- instead of leaving a fenced attempt advanced without a current deployment.
  perform 1
    from public.project_deployments d
   where d.project_id = v_row.project_id
     and d.provider = 'railway'
     for update;
  if not found then
    return false;
  end if;

  v_advanced := public.advance_hosting_attempt(p_attempt_id, v_worker, v_lifecycle, p_fields);
  if not v_advanced then
    return false;
  end if;

  -- Read AFTER the fenced advance, so the deployment row gets the error code and
  -- summary this call just wrote — never the previous attempt's values.
  select * into v_row
    from public.hosting_deployment_attempts a
   where a.id = p_attempt_id;
  if not found then
    return false;
  end if;

  v_target_status := case
    when v_lifecycle = 'ready' then 'ready'
    when v_lifecycle in ('failed', 'cancelled') then 'error'
    when v_lifecycle = 'cancelling' then 'building'
    when v_lifecycle = 'deleting' then 'unpublishing'
    when v_lifecycle = 'deleted' then 'unpublished'
    else 'building'
  end;
  v_domain_status := case
    when v_lifecycle = 'ready' then 'verified'
    when v_lifecycle in ('failed', 'cancelled') then 'error'
    else 'pending'
  end;

  update public.project_deployments d
     set status = v_target_status,
         url = case
                 when v_lifecycle = 'ready' then 'https://' || v_hostname
                 when v_lifecycle = 'deleted' then null
                 else d.url
               end,
         railway_project_id = coalesce(v_row.railway_project_id, d.railway_project_id),
         railway_service_id = coalesce(v_row.railway_service_id, d.railway_service_id),
         railway_environment_id = coalesce(v_row.railway_environment_id, d.railway_environment_id),
         railway_deployment_id = coalesce(v_row.railway_deployment_id, d.railway_deployment_id),
         source_commit_sha = coalesce(v_row.source_commit_sha, d.source_commit_sha),
         dns_status = coalesce(v_row.dns_status, d.dns_status),
         certificate_status = coalesce(v_row.certificate_status, d.certificate_status),
         mavly_hostname = v_hostname,
         mavly_domain_status = v_domain_status,
         last_unpublished_at = case
           when v_lifecycle = 'deleted' then now()
           else d.last_unpublished_at
         end,
         mavly_domain_checked_at = now(),
         error_code = case when v_lifecycle in ('failed', 'cancelled')
                           then left(coalesce(v_row.error_code, 'HOSTING_FAILED'), 120)
                           when v_lifecycle = 'ready' then null else d.error_code end,
         error_message = case when v_lifecycle in ('failed', 'cancelled')
                              then left(coalesce(v_row.error_summary, 'The hosting provider did not finish this deployment.'), 500)
                              when v_lifecycle = 'ready' then null else d.error_message end,
         last_published_at = case when v_lifecycle = 'ready' and d.last_published_at is null
                                  then now() else d.last_published_at end,
         updated_at = now()
   where d.project_id = v_row.project_id
     and d.provider = 'railway';

  if not found then
    return false;
  end if;

  return true;
end;
$$;

revoke all on function public.apply_hosting_attempt_result(uuid, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.apply_hosting_attempt_result(uuid, text, text, jsonb)
  to service_role;

-- Workers and the status route use this marker to refuse a deployment whose
-- database has migration 72 but not these fencing guarantees.
insert into public.hosting_schema_state (singleton, version)
values (true, 76)
on conflict (singleton) do update
   set version = greatest(public.hosting_schema_state.version, excluded.version),
       updated_at = now();
