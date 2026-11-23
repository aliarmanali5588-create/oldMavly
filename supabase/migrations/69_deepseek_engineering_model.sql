-- Switch the exact-model OpenRouter verification gate to the DeepSeek V4.1
-- Flash 1017 engineering model. Migration 68 is already applied in production
-- and is never edited or re-run; this migration replaces only the model-id
-- constraint and the two model-id literals in its RPCs. Verification lifecycle,
-- TTL, RLS, grants and schema version are unchanged.
--
-- The previous production model id is retained here as a comment for rollback:
--   anthropic/claude-opus-5.5

alter table public.engineering_model_verification
  drop constraint if exists engineering_model_verification_model_id_check;

-- A verification row written for the previous model cannot satisfy the new
-- constraint. Clear the stale evidence first: it is a 90-second status cache,
-- not durable history, and the worker rewrites it on its next check.
delete from public.engineering_model_verification
  where model_id is distinct from 'deepseek/deepseek-v4.1-flash-1017';

alter table public.engineering_model_verification
  add constraint engineering_model_verification_model_id_check
  check (model_id = 'deepseek/deepseek-v4.1-flash-1017');

create or replace function public.record_engineering_model_verification(
  p_model_id text,
  p_runtime_id text,
  p_credential_fingerprint text,
  p_status text
)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_checked_at timestamptz := now();
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'SERVICE_ROLE_REQUIRED' using errcode = '42501';
  end if;
  if p_model_id is distinct from 'deepseek/deepseek-v4.1-flash-1017' then
    raise exception 'UNSUPPORTED_MODEL' using errcode = '22023';
  end if;
  if p_runtime_id is null or p_runtime_id !~ '^railway:[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}$' then
    raise exception 'INVALID_RUNTIME_ID' using errcode = '22023';
  end if;
  if p_credential_fingerprint is not null and p_credential_fingerprint !~ '^[0-9a-f]{64}$' then
    raise exception 'INVALID_CREDENTIAL_FINGERPRINT' using errcode = '22023';
  end if;
  if p_status not in (
    'available',
    'unavailable',
    'unauthorized',
    'rate_limited',
    'provider_error',
    'unreachable',
    'not_configured',
    'malformed'
  ) then
    raise exception 'INVALID_PROVIDER_STATUS' using errcode = '22023';
  end if;
  if p_status = 'available' and p_credential_fingerprint is null then
    raise exception 'CREDENTIAL_REQUIRED_FOR_VERIFICATION' using errcode = '22023';
  end if;

  insert into public.engineering_model_verification (
    singleton,
    model_id,
    runtime_id,
    credential_fingerprint,
    provider_status,
    checked_at,
    expires_at,
    updated_at
  )
  values (
    true,
    p_model_id,
    p_runtime_id,
    p_credential_fingerprint,
    p_status,
    v_checked_at,
    v_checked_at + interval '90 seconds',
    v_checked_at
  )
  on conflict (singleton) do update
  set model_id = excluded.model_id,
      runtime_id = excluded.runtime_id,
      credential_fingerprint = excluded.credential_fingerprint,
      provider_status = excluded.provider_status,
      checked_at = excluded.checked_at,
      expires_at = excluded.expires_at,
      updated_at = excluded.updated_at;
end;
$$;

revoke all on function public.record_engineering_model_verification(text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.record_engineering_model_verification(text, text, text, text)
  to service_role;

create or replace function public.engineering_model_verification_status()
returns table (
  model_id text,
  status text,
  verified boolean,
  runtime text,
  checked_at timestamptz,
  expires_at timestamptz
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select
    'deepseek/deepseek-v4.1-flash-1017'::text,
    coalesce(v.provider_status, 'not_checked')::text,
    coalesce(
      v.provider_status = 'available'
      and v.credential_fingerprint is not null
      and v.checked_at > now() - interval '90 seconds'
      and v.expires_at > now(),
      false
    ),
    case when v.runtime_id like 'railway:%' then 'railway'::text else null::text end,
    v.checked_at,
    v.expires_at
  from (select true as singleton) as one
  left join public.engineering_model_verification as v using (singleton);
$$;

revoke all on function public.engineering_model_verification_status()
  from public, anon;
grant execute on function public.engineering_model_verification_status()
  to authenticated, service_role;
