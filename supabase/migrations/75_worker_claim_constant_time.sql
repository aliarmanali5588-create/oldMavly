-- Forward-only hardening of the migration 71 Railway claim proof comparison.
--
-- Migration 71 is intentionally left untouched. This replacement keeps the same
-- role, worker-id, secret-length and database-held SHA-256 authority, but compares
-- all 64 hexadecimal characters in a fixed loop instead of stopping at the first
-- differing character. It does not add proof requirements to unrelated admin RPCs.

begin;

do $$
begin
  if to_regclass('mavly_private.generation_worker_claim_authorization') is null
     or to_regprocedure('mavly_private.assert_generation_worker_claim(text,text)') is null then
    raise exception 'MIGRATION_71_REQUIRED' using errcode = '55000';
  end if;
end $$;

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
  v_actual_hash text;
  v_diff integer := 0;
  v_index integer;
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
  if length(v_expected_hash) <> 64 then
    raise exception 'WORKER_CLAIM_NOT_CONFIGURED' using errcode = '55000';
  end if;

  v_actual_hash := encode(sha256(convert_to(p_claim_secret, 'UTF8')), 'hex');

  -- Always inspect every hex character. `#` is PostgreSQL's integer bitwise
  -- XOR operator; accumulating the differences avoids a short-circuiting
  -- string comparison. This bounds content-dependent timing from the hash
  -- comparison itself; it is not a claim about network or scheduler timing.
  for v_index in 1..64 loop
    v_diff := v_diff # (
      ascii(substr(v_actual_hash, v_index, 1))
      # ascii(substr(v_expected_hash, v_index, 1))
    );
  end loop;

  if v_diff <> 0 then
    raise exception 'WORKER_CLAIM_UNAUTHORIZED' using errcode = '42501';
  end if;
end;
$$;

revoke all on function mavly_private.assert_generation_worker_claim(text, text)
  from public, anon, authenticated, service_role;

comment on function mavly_private.assert_generation_worker_claim(text, text) is
  'Private Railway proof check. The secret hash stays in mavly_private; the fixed 64-character comparison is not content-short-circuited.';

-- Advance the worker capability marker so an environment that applied 71 but
-- not this hardening cannot pass the worker preflight with the old comparison.
create or replace function public.generation_worker_schema_version()
returns integer
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  select 75;
$$;

revoke all on function public.generation_worker_schema_version()
  from public, anon, authenticated;
grant execute on function public.generation_worker_schema_version() to service_role;

comment on function public.generation_worker_schema_version() is
  'Worker schema marker. 75 requires the fixed-length Railway claim proof comparison; it supersedes marker 71.';

commit;
