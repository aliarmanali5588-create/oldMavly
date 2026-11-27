-- ═══════════════════════════════════════════════════════════════════════════
-- 85_signup_credit_grant.sql — exactly-once 10-credit signup allocation
-- ═══════════════════════════════════════════════════════════════════════════
--
-- ADDITIVE. Apply after 31_credit_foundation.sql and 32_credit_reliability_hardening.sql.
-- It does not alter an existing table, column, constraint, policy or grant, and it
-- creates no second ledger and no second auth trigger.
--
-- ═══ WHAT THIS INSTALLS ═══
--
--   signup_credit_schema_version()   capability marker (85)
--   signup_credit_amount()           the ONE definition of the signup amount (10)
--   signup_credit_key(uuid)          the ONE definition of the idempotency key
--   grant_signup_credits(uuid)       owner-only atomic signup allocation
--   handle_new_user()                EXTENDED: profile + admin notification + grant
--   signup_credit_status()           reconciliation report (counts only)
--   backfill_signup_credits()        batched, repeatable, dry-runnable backfill
--
-- ═══ WHY A DEDICATED HELPER INSTEAD OF grant_credits() ═══
--
-- `public.grant_credits()` refuses every caller whose `auth.role()` is not
-- `service_role`. The auth trigger runs while GoTrue inserts `auth.users`; there is
-- no PostgREST request, so `auth.role()` is NULL and `grant_credits()` raises
-- FORBIDDEN. Relaxing that guard would weaken the service-role-only funding
-- boundary for every other caller, so this migration adds a narrowly scoped
-- allocation primitive instead. It is NOT a second ledger: it writes the same
-- `public.credit_accounts` row and the same append-only `public.credit_ledger`,
-- under the same per-user advisory lock and the same account row lock, with the
-- same idempotency contract. `grant_credits()` is untouched.
--
-- ═══ PRIVILEGE MODEL ═══
--
-- `grant_signup_credits()`, `signup_credit_amount()` and `signup_credit_key()` are
-- granted to NO role. They are reachable only by the owner, which is how the
-- SECURITY DEFINER trigger reaches them: inside a definer function `current_user`
-- is the owner, so the nested call passes the EXECUTE check. This is the same
-- pattern migration 52 already relies on (`handle_new_user` calls
-- `record_admin_notification`, which is not granted to the auth role either).
--
-- `signup_credit_status()` and `backfill_signup_credits()` are granted to
-- `service_role` only, so an operator can produce the report and run the backfill
-- without a database superuser session. No authenticated or anon role may call
-- any of them, and no caller can supply the amount: it is a function of the
-- database, not an argument.
--
-- ═══ ATOMICITY ═══
--
-- The allocation is part of the same transaction as the `auth.users` insert. If it
-- raises, the user row, the profile, the admin notification and the credit rows
-- all roll back together: there is no state in which a user exists with a
-- silently-missing grant. The client-visible failure is the truthful one
-- (GoTrue reports "Database error saving new user") and it appears in the
-- Postgres log; `signup_credit_status()` then names the affected population.

begin;

-- ── 1. Preflight ────────────────────────────────────────────────────────────
-- ⚠️ FAIL HERE, NOT AT SIGNUP. Without the credit foundation this function could
-- not write the ledger, and applying the trigger anyway would turn every signup
-- into a database error. A migration-time refusal is the safe failure.

do $preflight$
begin
  if to_regclass('public.credit_accounts') is null
     or to_regclass('public.credit_ledger') is null then
    raise exception 'MIGRATION_REQUIRED: apply 31_credit_foundation.sql before 85_signup_credit_grant.sql'
      using errcode = 'P0001';
  end if;
  if to_regprocedure('public.lock_credit_account(uuid)') is null then
    raise exception 'MIGRATION_REQUIRED: 31_credit_foundation.sql is only partially applied (lock_credit_account is missing)'
      using errcode = 'P0001';
  end if;
end;
$preflight$;

-- ── 2. Capability marker ────────────────────────────────────────────────────

create or replace function public.signup_credit_schema_version()
returns integer
language sql
stable
security invoker
set search_path = ''
as $$
  select 85;
$$;

comment on function public.signup_credit_schema_version() is
  'Signup-credit schema marker. 85 means the idempotent signup grant, the extended auth trigger, the backfill RPC and the reconciliation report are installed. It does not change credit_schema_version() (32), which remains the foundation marker.';

revoke all on function public.signup_credit_schema_version() from public, anon;
grant execute on function public.signup_credit_schema_version() to authenticated, service_role;

-- ── 3. The single source of the amount and the idempotency identity ─────────
-- Both are database-owned. No API, RPC argument or request may supply either one.

create or replace function public.signup_credit_amount()
returns bigint
language sql
immutable
security invoker
set search_path = ''
as $$
  select 10::bigint;
$$;

comment on function public.signup_credit_amount() is
  'The signup credit allowance in whole credits. The only definition in the system; the grant, the backfill and the report all read it.';

revoke all on function public.signup_credit_amount() from public, anon, authenticated;

create or replace function public.signup_credit_key(p_user_id uuid)
returns text
language sql
immutable
security invoker
set search_path = ''
as $$
  select 'signup:' || p_user_id::text;
$$;

comment on function public.signup_credit_key(uuid) is
  'The deterministic, user-scoped idempotency key of the signup grant. Because credit_ledger is unique on (user_id, idempotency_key), the key is what makes the allocation exactly-once.';

revoke all on function public.signup_credit_key(uuid) from public, anon, authenticated;

-- ── 4. The allocation primitive ─────────────────────────────────────────────

/**
 * Allocate the signup allowance to one auth user, exactly once.
 *
 * Same accounting contract as `grant_credits()`:
 *   · the per-user advisory lock serializes every credit write for this user;
 *   · `lock_credit_account()` creates the account row if needed and row-locks it;
 *   · balance and ledger are written in one statement pair inside one transaction;
 *   · `after = before + 10` keeps `sum(amount_credits) = balance_credits`.
 *
 * A second call for the same user returns `existing` and writes nothing. A
 * pre-existing grant under this key with a different operation or amount is an
 * integrity fault: it raises instead of silently topping the balance up.
 */
create or replace function public.grant_signup_credits(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_amount bigint := public.signup_credit_amount();
  v_key text;
  v_existing public.credit_ledger;
  v_account public.credit_accounts;
begin
  if p_user_id is null then
    raise exception 'INVALID_SIGNUP_GRANT' using errcode = '22023';
  end if;

  -- The identity must be a real auth user. The trigger passes NEW.id, which the
  -- same transaction inserted and can already see.
  if not exists (
    select 1 from auth.users u where u.id = p_user_id
  ) then
    raise exception 'INVALID_SIGNUP_GRANT' using errcode = '22023',
      detail = 'The signup grant target is not an existing auth user.';
  end if;

  v_key := public.signup_credit_key(p_user_id);

  perform pg_advisory_xact_lock(hashtext('mavly:credit:' || p_user_id::text));

  select * into v_existing
  from public.credit_ledger l
  where l.user_id = p_user_id and l.idempotency_key = v_key;

  if found then
    if v_existing.operation <> 'grant' or v_existing.amount_credits <> v_amount then
      /*
       * A corrupt or hand-written row owns the signup key. Refusing is the only
       * truthful answer: granting a second allowance would double-pay, and
       * rewriting the row would violate the append-only ledger.
       */
      raise warning 'mavly.signup_credit integrity_mismatch user_id=% operation=% amount=%',
        p_user_id, v_existing.operation, v_existing.amount_credits;
      raise exception 'SIGNUP_CREDIT_INTEGRITY_MISMATCH' using errcode = 'P0001',
        detail = 'The signup grant key exists with a different operation or amount.';
    end if;
    return jsonb_build_object(
      'status', 'existing',
      'amount', v_existing.amount_credits,
      'balance', v_existing.balance_after_credits
    );
  end if;

  select * into v_account from public.lock_credit_account(p_user_id);

  update public.credit_accounts a
  set balance_credits = a.balance_credits + v_amount,
      version = a.version + 1,
      updated_at = now()
  where a.user_id = p_user_id
  returning * into v_account;

  insert into public.credit_ledger (
    user_id, operation, amount_credits, reserved_delta_credits,
    balance_after_credits, reserved_after_credits,
    idempotency_key, reason, metadata
  ) values (
    p_user_id,
    'grant',
    v_amount,
    0,
    v_account.balance_credits,
    v_account.reserved_credits,
    v_key,
    'Signup credit grant',
    jsonb_build_object('source', 'signup', 'signupCredits', v_amount)
  );

  return jsonb_build_object(
    'status', 'applied',
    'amount', v_amount,
    'balance', v_account.balance_credits
  );
end;
$$;

comment on function public.grant_signup_credits(uuid) is
  'Owner-only exactly-once signup allocation. Writes the existing credit_accounts/credit_ledger pair under the existing per-user lock; idempotent on signup:<user_id>; refuses a conflicting existing row.';

revoke all on function public.grant_signup_credits(uuid) from public, anon, authenticated;

-- ── 5. Extend the existing signup trigger function ──────────────────────────
-- ⚠️ REDEFINED, NOT DUPLICATED. `on_auth_user_created` stays the only auth.users
-- trigger from migration 01. Everything migration 52 added is preserved
-- verbatim: the profile upsert with its conflict handling and metadata fallbacks,
-- the trusted `user_signup` admin notification and its deduplication key, and the
-- fixed empty `search_path` with fully qualified names. The single addition is
-- the credit allocation, which keeps it in the same transaction as the signup.

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text := nullif(btrim(new.email), '');
  v_provider text := nullif(
    coalesce(
      new.raw_app_meta_data ->> 'provider',
      new.raw_user_meta_data ->> 'provider'
    ),
    ''
  );
begin
  insert into public.profiles (id, full_name, avatar_url)
  values (
    new.id,
    nullif(
      coalesce(
        new.raw_user_meta_data ->> 'full_name',
        new.raw_user_meta_data ->> 'name'
      ),
      ''
    ),
    nullif(new.raw_user_meta_data ->> 'avatar_url', '')
  )
  on conflict (id) do update
    set full_name = coalesce(excluded.full_name, public.profiles.full_name),
        avatar_url = coalesce(excluded.avatar_url, public.profiles.avatar_url),
        updated_at = now();

  perform public.record_admin_notification(
    'user_signup',
    'New User Registered',
    case
      when v_email is null then 'A new user has successfully registered on Mavly.'
      else format('A new user %s has joined Mavly.', v_email)
    end,
    new.id,
    jsonb_build_object(
      'eventType', 'user_signup',
      'userId', new.id,
      'email', v_email,
      'registeredAt', new.created_at,
      'provider', v_provider
    ),
    format('user_signup:%s', new.id),
    new.created_at
  );

  /*
   * The signup allowance. Deliberately NOT wrapped in an exception handler: a
   * failed allocation must not commit a user who appears fully initialized.
   */
  perform public.grant_signup_credits(new.id);

  return new;
end;
$$;

revoke all on function public.handle_new_user() from public, anon, authenticated;

comment on function public.handle_new_user() is
  'The only auth.users insert trigger function. Creates the profile, records the admin signup notification and allocates the signup credits in the signup transaction.';

-- ── 6. Reconciliation report ────────────────────────────────────────────────
-- The ledger is the only authority: a missing credit_accounts row proves nothing,
-- because the account row is created lazily and a user can hold credits from a
-- purchase or an administrative adjustment without ever having a signup grant.

create or replace function public.signup_credit_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_amount bigint := public.signup_credit_amount();
  v_total bigint;
  v_granted bigint;
  v_missing bigint;
  v_mismatched bigint;
begin
  select count(*) into v_total from auth.users u;

  select count(*) into v_granted
  from auth.users u
  join public.credit_ledger l
    on l.user_id = u.id
   and l.idempotency_key = public.signup_credit_key(u.id)
  where l.operation = 'grant'
    and l.amount_credits = v_amount;

  select count(*) into v_missing
  from auth.users u
  where not exists (
    select 1 from public.credit_ledger l
    where l.user_id = u.id
      and l.idempotency_key = public.signup_credit_key(u.id)
  );

  select count(*) into v_mismatched
  from auth.users u
  join public.credit_ledger l
    on l.user_id = u.id
   and l.idempotency_key = public.signup_credit_key(u.id)
  where l.operation <> 'grant'
     or l.amount_credits <> v_amount;

  return jsonb_build_object(
    'schemaVersion', public.signup_credit_schema_version(),
    'signupCredits', v_amount,
    'totalUsers', v_total,
    'granted', v_granted,
    'missing', v_missing,
    'mismatched', v_mismatched
  );
end;
$$;

comment on function public.signup_credit_status() is
  'Service-role-only signup-credit reconciliation report: total users, users holding a correct signup grant, users missing it, and users whose signup key is inconsistent. Counts only, no user identifiers.';

revoke all on function public.signup_credit_status() from public, anon, authenticated;
grant execute on function public.signup_credit_status() to service_role;

-- ── 7. Backfill ─────────────────────────────────────────────────────────────
/**
 * Allocate the signup allowance to existing users who never received it.
 *
 * Eligibility is the ABSENCE of the deterministic signup key in the ledger, never
 * a zero balance and never a missing account row: a user who bought credits or
 * received an administrative adjustment still gets their signup grant, and a user
 * whose balance is already positive is not skipped.
 *
 * Repeatable and bounded. Each call handles at most p_limit (1..1000) users in
 * `created_at` order, so the operator controls how much of the table is touched at
 * once, `remaining` reaches zero, and re-running a completed backfill grants
 * nothing. Each user is granted in its own subtransaction: one failure cannot
 * poison the batch, and it cannot leave a partial balance/ledger pair for that
 * user either.
 *
 * `p_dry_run` only counts, so the operator can size the work first.
 */
create or replace function public.backfill_signup_credits(
  p_limit integer default 200,
  p_dry_run boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 200), 1), 1000);
  v_candidate uuid;
  v_scanned integer := 0;
  v_granted integer := 0;
  v_existing integer := 0;
  v_failed integer := 0;
  v_remaining bigint;
  v_failures jsonb := '[]'::jsonb;
  v_result jsonb;
begin
  for v_candidate in
    select u.id
    from auth.users u
    where not exists (
      select 1 from public.credit_ledger l
      where l.user_id = u.id
        and l.idempotency_key = public.signup_credit_key(u.id)
    )
    order by u.created_at asc, u.id asc
    limit v_limit
  loop
    v_scanned := v_scanned + 1;

    if p_dry_run then
      continue;
    end if;

    begin
      v_result := public.grant_signup_credits(v_candidate);
      if coalesce(v_result ->> 'status', '') = 'applied' then
        v_granted := v_granted + 1;
      else
        v_existing := v_existing + 1;
      end if;
    exception when others then
      -- Counted and reported, never swallowed: the operator sees the count and a
      -- bounded sample of reasons. No email, token or balance is included.
      v_failed := v_failed + 1;
      if jsonb_array_length(v_failures) < 20 then
        v_failures := v_failures || jsonb_build_array(
          jsonb_build_object(
            'userId', v_candidate,
            'reason', left(coalesce(sqlerrm, 'unknown'), 200)
          )
        );
      end if;
    end;
  end loop;

  select count(*) into v_remaining
  from auth.users u
  where not exists (
    select 1 from public.credit_ledger l
    where l.user_id = u.id
      and l.idempotency_key = public.signup_credit_key(u.id)
  );

  return jsonb_build_object(
    'schemaVersion', public.signup_credit_schema_version(),
    'signupCredits', public.signup_credit_amount(),
    'dryRun', p_dry_run,
    'limit', v_limit,
    'scanned', v_scanned,
    'granted', v_granted,
    'alreadyGranted', v_existing,
    'failed', v_failed,
    'failures', v_failures,
    'remaining', v_remaining
  );
end;
$$;

comment on function public.backfill_signup_credits(integer, boolean) is
  'Service-role-only, batched, repeatable backfill of the signup allowance for users whose deterministic signup key is absent from the ledger. Preserves every existing balance and ledger row.';

revoke all on function public.backfill_signup_credits(integer, boolean) from public, anon, authenticated;
grant execute on function public.backfill_signup_credits(integer, boolean) to service_role;

commit;
