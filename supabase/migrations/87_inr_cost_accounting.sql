-- ═══════════════════════════════════════════════════════════════════════════
-- 87_inr_cost_accounting.sql — rupee-denominated AI cost accounting
-- ═══════════════════════════════════════════════════════════════════════════
--
-- ADDITIVE. Apply after 31, 32, 85 and 86 (86 also extends ai_usage_attempts, with
-- different columns; this migration's `add column if not exists` is independent of it).
-- It adds one conversion authority, one
-- provenance column set and one service-role recording RPC. It does not alter any
-- existing column, constraint, policy or grant, and it does **not** change how
-- credits are reserved or settled: `settle_generation_reservation()` and
-- `credit_reservations` are untouched.
--
-- ═══ WHY ═══
--
-- Before this migration every cost in the database was USD and no code turned a
-- provider bill into credits. `ai_usage_attempts.actual_cost_usd` was evidence,
-- not a charge; the charge was the fixed `credit_project_policies` price. This
-- migration records what the bill actually was in rupees, with the rate that
-- produced it, so a later approved settlement step has auditable inputs.
--
-- ═══ THE RULE (must match src/lib/credits/accounting.ts) ═══
--
--   one credit        = ₹0.35  (35 paise)
--   credits(paise)    = 0                     when paise <= 0
--                     = ceil(paise / 35)      otherwise
--
-- Both implementations are asserted against each other by
-- tests/inr-credit-accounting.test.ts. Integer arithmetic only: no float, no
-- rounding mode ambiguity, and a positive bill can never become zero credits.
--
-- ═══ CURRENCY ═══
--
-- `provider_currency` records what the provider actually billed. `actual_cost_usd`
-- keeps its existing meaning (the USD amount) for every historical row. An INR bill
-- needs no rate and is never converted twice; a USD bill without a rate is left
-- unnormalised rather than guessed.
--
-- ═══ NOT DONE HERE ═══
--
-- Actual-cost *settlement* (billing `credits_equivalent` instead of the fixed
-- reservation) is deliberately absent: `credit_reservations`' status check requires
-- consumed = amount, so partial consumption needs a non-additive constraint change
-- plus an approved maximum-exposure policy. See
-- docs/architecture/phase-2-inr-credit-accounting.md.

begin;

-- ── 1. Capability marker ────────────────────────────────────────────────────

create or replace function public.inr_accounting_schema_version()
returns integer
language sql
stable
security invoker
set search_path = ''
as $$
  select 87;
$$;

comment on function public.inr_accounting_schema_version() is
  'INR accounting schema marker. 87 means the ₹0.35 conversion authority, cost provenance columns and the service-role INR recording RPC are installed. It does not imply actual-cost settlement.';

revoke all on function public.inr_accounting_schema_version() from public, anon;
grant execute on function public.inr_accounting_schema_version() to authenticated, service_role;

-- ── 2. The conversion authority ─────────────────────────────────────────────

create or replace function public.credit_cost_quantum_paise()
returns bigint
language sql
immutable
security invoker
set search_path = ''
as $$
  select 35::bigint;
$$;

comment on function public.credit_cost_quantum_paise() is
  'The maximum AI cost one credit represents, in paise (₹0.35). The only definition in SQL; src/lib/credits/accounting.ts mirrors it.';

revoke all on function public.credit_cost_quantum_paise() from public, anon, authenticated;

create or replace function public.credits_for_inr_paise(p_inr_paise bigint)
returns bigint
language sql
immutable
security invoker
set search_path = ''
as $$
  select case
    when coalesce(p_inr_paise, 0) <= 0 then 0::bigint
    else (
      coalesce(p_inr_paise, 0) + public.credit_cost_quantum_paise() - 1
    ) / public.credit_cost_quantum_paise()
  end;
$$;

comment on function public.credits_for_inr_paise(bigint) is
  'Credits for a rupee-paise AI cost: 0 for a non-positive bill, otherwise ceil(paise / 35). Integer-only, identical to the TypeScript authority.';

revoke all on function public.credits_for_inr_paise(bigint) from public, anon, authenticated;

-- ── 3. Cost provenance ──────────────────────────────────────────────────────

alter table public.ai_usage_attempts
  add column if not exists provider_currency text,
  add column if not exists provider_cost_amount numeric(20, 9),
  add column if not exists actual_cost_inr_paise bigint,
  add column if not exists credits_equivalent bigint,
  add column if not exists fx_rate_micros bigint,
  add column if not exists fx_source text,
  add column if not exists fx_captured_at timestamptz;

comment on column public.ai_usage_attempts.provider_currency is
  'The currency the provider actually billed in. NULL on historical rows, whose only recorded cost is actual_cost_usd.';
comment on column public.ai_usage_attempts.provider_cost_amount is
  'The provider-reported amount in provider_currency, preserved verbatim next to the normalised rupee figure.';
comment on column public.ai_usage_attempts.actual_cost_inr_paise is
  'The actual provider bill normalised to paise. Written once and never rewritten, so a historical charge cannot move with the exchange rate.';
comment on column public.ai_usage_attempts.credits_equivalent is
  'credits_for_inr_paise(actual_cost_inr_paise): what the actual bill represents under the ₹0.35 quantum. NOT a charge — settlement still uses the fixed reservation.';
comment on column public.ai_usage_attempts.fx_rate_micros is
  'INR per USD scaled by 1e6, captured with the row. NULL for an INR bill (nothing was converted).';

do $constraints$
begin
  if not exists (
    select 1 from pg_constraint where conname = 'ai_usage_attempts_provider_currency_check'
  ) then
    alter table public.ai_usage_attempts
      add constraint ai_usage_attempts_provider_currency_check
      check (provider_currency is null or provider_currency in ('USD', 'INR'));
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'ai_usage_attempts_inr_cost_non_negative'
  ) then
    alter table public.ai_usage_attempts
      add constraint ai_usage_attempts_inr_cost_non_negative
      check (
        (actual_cost_inr_paise is null or actual_cost_inr_paise >= 0)
        and (credits_equivalent is null or credits_equivalent >= 0)
        and (provider_cost_amount is null or provider_cost_amount >= 0)
        and (fx_rate_micros is null or fx_rate_micros > 0)
      );
  end if;

  if not exists (
    select 1 from pg_constraint where conname = 'ai_usage_attempts_inr_cost_currency_pair'
  ) then
    alter table public.ai_usage_attempts
      add constraint ai_usage_attempts_inr_cost_currency_pair
      -- A normalised rupee figure only exists with the currency that produced it.
      check (
        actual_cost_inr_paise is null
        or provider_currency is not null
      );
  end if;
end;
$constraints$;

create index if not exists ai_usage_attempts_inr_idx
  on public.ai_usage_attempts (run_id)
  where actual_cost_inr_paise is not null;

-- ── 4. Recording RPC (service role only) ────────────────────────────────────
/**
 * Normalise a run's recorded provider cost into INR, once.
 *
 * USD rows are converted with the supplied rate; INR rows are taken as-is. Rows
 * that already carry `actual_cost_inr_paise` are NEVER rewritten: the rate a
 * historical charge was computed with is part of the record, so moving the rate
 * cannot restate it.
 *
 * ⚠️ NO RATE, NO WRITE. A USD bill without a positive rate returns
 * `missing_exchange_rate` and leaves every column untouched — an unknown cost is
 * never recorded as zero.
 *
 * Returns totals only. It does not settle, reserve or move any credit balance.
 */
create or replace function public.record_run_inr_billing(
  p_run_id uuid,
  p_fx_rate_micros bigint default null,
  p_fx_source text default null,
  p_fx_captured_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_source text := nullif(btrim(coalesce(p_fx_source, '')), '');
  v_row record;
  v_inr_paise bigint;
  v_credits bigint;
  v_recorded integer := 0;
  v_pending integer := 0;
  v_missing_rate integer := 0;
  v_total_paise bigint := 0;
  v_total_credits bigint := 0;
  v_currency text;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;
  if p_run_id is null then
    raise exception 'INVALID_RUN' using errcode = '22023';
  end if;

  for v_row in
    select a.id,
           a.actual_cost_usd,
           a.provider_currency,
           a.actual_cost_inr_paise,
           a.credits_equivalent
    from public.ai_usage_attempts a
    where a.run_id = p_run_id
    order by a.attempt_index asc, a.id asc
    for update
  loop
    if v_row.actual_cost_inr_paise is not null then
      -- Already normalised: immutable, so it is counted, never rewritten.
      v_recorded := v_recorded + 1;
      v_total_paise := v_total_paise + v_row.actual_cost_inr_paise;
      v_total_credits := v_total_credits + coalesce(v_row.credits_equivalent, 0);
      continue;
    end if;

    if v_row.actual_cost_usd is null then
      -- Unknown cost stays unknown; nothing is invented for it.
      v_pending := v_pending + 1;
      continue;
    end if;

    v_currency := coalesce(v_row.provider_currency, 'USD');

    if v_currency = 'INR' then
      /*
       * An INR bill is already the accounting currency. Storing it in
       * `actual_cost_usd` would be a unit error, so it is refused rather than
       * multiplied by a rate.
       */
      raise exception 'INVALID_PROVIDER_CURRENCY'
        using errcode = '22023',
              detail = 'An INR provider cost must be recorded in provider_cost_amount, not actual_cost_usd.';
    end if;

    if p_fx_rate_micros is null or p_fx_rate_micros <= 0 then
      v_missing_rate := v_missing_rate + 1;
      continue;
    end if;
    if v_source is null or p_fx_captured_at is null then
      raise exception 'INVALID_EXCHANGE_RATE'
        using errcode = '22023',
              detail = 'A rate needs both a source and a capture timestamp.';
    end if;

    /*
     * USD (micro-dollars, ÷1e6) × rate (INR/USD, ÷1e6) = INR ×1e12.
     * One paisa is INR ×1e2, so divide by 1e10 and round UP — a positive bill
     * must never truncate to zero.
     */
    v_inr_paise := ceil(
      (v_row.actual_cost_usd * 1000000) * p_fx_rate_micros / 10000000000
    )::bigint;
    v_credits := public.credits_for_inr_paise(v_inr_paise);

    update public.ai_usage_attempts a
    set provider_currency = 'USD',
        provider_cost_amount = v_row.actual_cost_usd,
        actual_cost_inr_paise = v_inr_paise,
        credits_equivalent = v_credits,
        fx_rate_micros = p_fx_rate_micros,
        fx_source = left(v_source, 120),
        fx_captured_at = p_fx_captured_at
    where a.id = v_row.id
      and a.actual_cost_inr_paise is null;

    v_recorded := v_recorded + 1;
    v_total_paise := v_total_paise + v_inr_paise;
    v_total_credits := v_total_credits + v_credits;
  end loop;

  return jsonb_build_object(
    'schemaVersion', public.inr_accounting_schema_version(),
    'status', case
      when v_missing_rate > 0 then 'missing_exchange_rate'
      else 'recorded'
    end,
    'recordedAttempts', v_recorded,
    'pendingAttempts', v_pending,
    'missingRateAttempts', v_missing_rate,
    'actualCostInrPaise', v_total_paise,
    'creditsEquivalent', v_total_credits,
    'quantumPaise', public.credit_cost_quantum_paise()
  );
end;
$$;

comment on function public.record_run_inr_billing(uuid, bigint, text, timestamptz) is
  'Service-role-only, write-once normalisation of a run''s recorded provider cost into INR, with the rate and provenance that produced it. Records evidence only; it does not settle or move credits.';

revoke all on function public.record_run_inr_billing(uuid, bigint, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.record_run_inr_billing(uuid, bigint, text, timestamptz)
  to service_role;

commit;
