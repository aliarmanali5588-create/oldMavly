-- Exact-model OpenRouter availability, refreshed by the Railway generation
-- runtime and readable as a bounded readiness signal by authenticated callers.
-- No provider credential or full fingerprint is exposed by the read function.

create table if not exists public.engineering_model_verification (
  singleton boolean primary key default true check (singleton),
  model_id text not null check (model_id = 'anthropic/claude-opus-5.5'),
  runtime_id text not null,
  credential_fingerprint text,
  provider_status text not null check (
    provider_status in (
      'available',
      'unavailable',
      'unauthorized',
      'rate_limited',
      'provider_error',
      'unreachable',
      'not_configured',
      'malformed'
    )
  ),
  checked_at timestamptz not null default now(),
  expires_at timestamptz not null,
  updated_at timestamptz not null default now(),
  constraint engineering_model_verification_runtime_check
    check (runtime_id ~ '^railway:[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}$'),
  constraint engineering_model_verification_fingerprint_check
    check (credential_fingerprint is null or credential_fingerprint ~ '^[0-9a-f]{64}$'),
  constraint engineering_model_verification_expiry_check
    check (expires_at > checked_at and expires_at <= checked_at + interval '2 minutes')
);

alter table public.engineering_model_verification enable row level security;
revoke all on public.engineering_model_verification from public, anon, authenticated;
grant select, insert, update, delete on public.engineering_model_verification to service_role;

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
  if p_model_id is distinct from 'anthropic/claude-opus-5.5' then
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
    'anthropic/claude-opus-5.5'::text,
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

create or replace function public.engineering_model_verification_schema_version()
returns integer
language sql
immutable
security definer
set search_path = public, pg_temp
as $$
  select 68;
$$;

revoke all on function public.engineering_model_verification_schema_version()
  from public, anon;
grant execute on function public.engineering_model_verification_schema_version()
  to authenticated, service_role;
