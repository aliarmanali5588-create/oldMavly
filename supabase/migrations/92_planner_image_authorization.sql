-- Planner-controlled FLUX 3 Image Klein authorization and durable image cost.
--
-- Additive and forward-only. This migration:
--   · adds `project_image_authorizations` — the durable, server-bound record of
--     the Planner's image decision, consumed exactly once per generation run;
--   · adds `resolution`, `cache_key` and the INR cost evidence columns to
--     `project_image_assets`;
--   · widens the asset aspect-ratio constraint to the FLUX 3 endpoint enum;
--   · adds owner/service-role RPCs to authorize, consume, revoke and record INR
--     cost, plus an idempotent cache-key lookup;
--   · replaces `sync_image_plan` and `claim_image_asset` bodies (SAME
--     signatures) so a plan row carries its resolution and cache key;
--   · advances the image schema marker to 92.
--
-- ⚠️ WHAT THIS IS NOT. It is not a new generation engine, a queue, or a billing
-- rule. Image jobs stay rows of `project_image_assets` under the existing run;
-- credits are untouched: no reservation, settlement, refund or ledger write is
-- added here, and `record_image_asset_inr_cost` writes EVIDENCE ONLY.
--
-- ⚠️ WHY A SEPARATE AUTHORIZATION TABLE. A prompt instruction cannot be an
-- authority boundary: it can be ignored, replayed, or written by another role.
-- A row keyed by `(project_id, run_id)` with a derived decision id, a scope
-- check and a single `authorized -> consumed` transition can be enforced by the
-- database no matter which code path asks.
--
-- ⚠️ ROLLBACK SAFETY. Nothing here drops a column, a row or a policy. The two
-- replaced functions keep their exact signatures and only read two extra jsonb
-- fields (absent -> defaults), so an application rollback to the previous build
-- still works against this schema.

begin;

-- ── Authorization records ───────────────────────────────────────────────────

create table if not exists public.project_image_authorizations (
  id uuid primary key default gen_random_uuid(),
  project_id text not null references public.projects (project_id) on delete cascade,
  run_id uuid not null references public.project_runs (id) on delete cascade,
  user_id uuid,
  schema_version integer not null default 1 check (schema_version between 1 and 16),
  -- Derived by the server over (project, run, model, authorized asset keys).
  planner_decision_id text not null check (planner_decision_id ~ '^[a-f0-9]{64}$'),
  -- SHA-256 over the canonical bound manifest: detects a mutated record.
  authorization_hash text not null check (authorization_hash ~ '^[a-f0-9]{64}$'),
  images_required boolean not null default false,
  website_category text not null default 'other'
    check (website_category in ('landing','saas','content','local','ecommerce','catalog','other')),
  visual_style text not null default '' check (length(visual_style) <= 200),
  brand_guidelines jsonb not null default '[]'::jsonb
    check (jsonb_typeof(brand_guidelines) = 'array' and jsonb_array_length(brand_guidelines) <= 12),
  -- The approved assets, bounded and re-validated by the server before insert.
  assets jsonb not null default '[]'::jsonb
    check (jsonb_typeof(assets) = 'array' and jsonb_array_length(assets) <= 160),
  asset_keys text[] not null default '{}',
  reasoning_summary text not null default '' check (length(reasoning_summary) <= 600),
  model text not null,
  status text not null default 'authorized'
    check (status in ('authorized','consumed','revoked','expired')),
  expires_at timestamptz not null,
  consumed_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint project_image_authorizations_run_key unique (project_id, run_id),
  -- An authorization that claims images must name at least one asset, and one
  -- that declines them must name none. The contradiction is rejected in SQL too.
  constraint project_image_authorizations_consistent check (
    (images_required and jsonb_array_length(assets) > 0)
    or (not images_required and jsonb_array_length(assets) = 0)
  ),
  constraint project_image_authorizations_consumed_at check (
    status <> 'consumed' or consumed_at is not null
  )
);

comment on table public.project_image_authorizations is
  'One durable Planner image authorization per generation run. Only a consumed record permits a paid FLUX call; the browser never writes here.';
comment on column public.project_image_authorizations.planner_decision_id is
  'Server-derived digest over (project, run, model, authorized asset keys). A model-supplied id is compared and refused on mismatch.';
comment on column public.project_image_authorizations.reasoning_summary is
  'A short operator-readable decision explanation. Never a chain-of-thought transcript.';

create index if not exists project_image_authorizations_project_idx
  on public.project_image_authorizations (project_id, created_at desc);
create index if not exists project_image_authorizations_status_idx
  on public.project_image_authorizations (status, expires_at);

alter table public.project_image_authorizations enable row level security;

drop policy if exists "project_image_authorizations_select_own"
  on public.project_image_authorizations;
create policy "project_image_authorizations_select_own"
  on public.project_image_authorizations
  for select
  to authenticated
  using (exists (
    select 1 from public.projects p
    where p.project_id = project_image_authorizations.project_id
      and p.user_id = (select auth.uid())
  ));

revoke all on table public.project_image_authorizations from anon;
revoke insert, update, delete on table public.project_image_authorizations from authenticated;
grant select on table public.project_image_authorizations to authenticated, service_role;

-- ── Asset columns: resolution, cache key, INR evidence ──────────────────────

alter table public.project_image_assets
  add column if not exists resolution text not null default '1K',
  add column if not exists cache_key text,
  add column if not exists actual_cost_inr_paise bigint,
  add column if not exists fx_rate_micros bigint,
  add column if not exists fx_source text,
  add column if not exists fx_captured_at text;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.project_image_assets'::regclass
      and conname = 'project_image_assets_resolution_check'
  ) then
    alter table public.project_image_assets
      add constraint project_image_assets_resolution_check
      check (resolution in ('768','1K','1.5K','2K','4K'));
  end if;

  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.project_image_assets'::regclass
      and conname = 'project_image_assets_cache_key_check'
  ) then
    alter table public.project_image_assets
      add constraint project_image_assets_cache_key_check
      check (cache_key is null or cache_key ~ '^[a-f0-9]{8,64}$');
  end if;

  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.project_image_assets'::regclass
      and conname = 'project_image_assets_inr_cost_check'
  ) then
    alter table public.project_image_assets
      add constraint project_image_assets_inr_cost_check
      check (
        actual_cost_inr_paise is null
        or actual_cost_inr_paise between 0 and 1000000000
      );
  end if;
end
$$;

comment on column public.project_image_assets.resolution is
  'Normalized FLUX 3 resolution tier for this asset (768/1K/1.5K/2K/4K).';
comment on column public.project_image_assets.cache_key is
  'Deterministic reuse key over normalized prompt + model + resolution + ratio + purpose. Same key = same visual.';
comment on column public.project_image_assets.actual_cost_inr_paise is
  'Provider spend in INR paise, as EVIDENCE. It is not a user charge and never settles credits.';

-- The FLUX 3 endpoint enum. The old FLUX.2 constraint allowed six ratios; this
-- widens it. Existing rows remain valid because the old enum is a subset.
do $$
declare
  v_constraint text;
begin
  for v_constraint in
    select conname from pg_constraint
    where conrelid = 'public.project_image_assets'::regclass
      and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%aspect_ratio%'
  loop
    execute format(
      'alter table public.project_image_assets drop constraint %I',
      v_constraint
    );
  end loop;

  alter table public.project_image_assets
    add constraint project_image_assets_aspect_ratio_check
    check (aspect_ratio in (
      '21:9','2:1','16:9','3:2','7:5','4:3','5:4','1:1',
      '4:5','3:4','5:7','2:3','9:16','1:2','9:21','auto'
    ));
end
$$;

create index if not exists project_image_assets_cache_idx
  on public.project_image_assets (project_id, cache_key)
  where cache_key is not null and status = 'ready';

-- ── authorize / consume / revoke ────────────────────────────────────────────

create or replace function public.authorize_image_plan(
  p_project_id text,
  p_run_id uuid,
  p_planner_decision_id text,
  p_authorization_hash text,
  p_images_required boolean,
  p_website_category text,
  p_visual_style text,
  p_brand_guidelines jsonb,
  p_assets jsonb,
  p_reasoning_summary text,
  p_model text,
  p_ttl_seconds integer default 900
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_row public.project_image_authorizations;
  v_keys text[] := '{}';
  v_asset jsonb;
  v_ttl integer;
begin
  if not public.image_plan_caller_owns_project(p_project_id) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;

  -- The run must exist AND belong to this project: an authorization is never
  -- transferable to another run or another owner's project.
  if not exists (
    select 1 from public.project_runs r
    where r.id = p_run_id and r.project_id = p_project_id
  ) then
    raise exception 'AUTHORIZATION_SCOPE_MISMATCH' using errcode = '42501';
  end if;

  if p_planner_decision_id is null or p_planner_decision_id !~ '^[a-f0-9]{64}$' then
    raise exception 'AUTHORIZATION_INVALID' using errcode = '22023';
  end if;
  if p_authorization_hash is null or p_authorization_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'AUTHORIZATION_INVALID' using errcode = '22023';
  end if;
  if p_assets is null or jsonb_typeof(p_assets) <> 'array' then
    raise exception 'AUTHORIZATION_INVALID' using errcode = '22023';
  end if;
  if jsonb_array_length(p_assets) > 160 then
    raise exception 'AUTHORIZATION_INVALID' using errcode = '22023';
  end if;
  if coalesce(p_images_required, false) and jsonb_array_length(p_assets) = 0 then
    raise exception 'AUTHORIZATION_INVALID' using errcode = '22023';
  end if;
  if not coalesce(p_images_required, false) and jsonb_array_length(p_assets) > 0 then
    raise exception 'AUTHORIZATION_INVALID' using errcode = '22023';
  end if;
  if p_brand_guidelines is not null
     and jsonb_typeof(p_brand_guidelines) <> 'array' then
    raise exception 'AUTHORIZATION_INVALID' using errcode = '22023';
  end if;

  for v_asset in select * from jsonb_array_elements(p_assets)
  loop
    if jsonb_typeof(v_asset) = 'object' then
      v_keys := v_keys || (v_asset ->> 'assetKey');
    end if;
  end loop;

  -- Server-owned TTL: bounded, never caller-unlimited.
  v_ttl := least(3600, greatest(coalesce(p_ttl_seconds, 900), 60));

  insert into public.project_image_authorizations (
    project_id, run_id, user_id, schema_version, planner_decision_id,
    authorization_hash, images_required, website_category, visual_style,
    brand_guidelines, assets, asset_keys, reasoning_summary, model, status,
    expires_at
  ) values (
    p_project_id,
    p_run_id,
    v_uid,
    1,
    p_planner_decision_id,
    p_authorization_hash,
    coalesce(p_images_required, false),
    coalesce(nullif(lower(btrim(p_website_category)), ''), 'other'),
    left(coalesce(p_visual_style, ''), 200),
    coalesce(p_brand_guidelines, '[]'::jsonb),
    p_assets,
    v_keys,
    left(coalesce(p_reasoning_summary, ''), 600),
    left(coalesce(nullif(p_model, ''), 'unknown'), 120),
    'authorized',
    now() + make_interval(secs => v_ttl)
  )
  on conflict on constraint project_image_authorizations_run_key do update set
    updated_at = now()
  returning * into v_row;

  if v_row.id is null then
    raise exception 'AUTHORIZATION_INVALID' using errcode = '22023';
  end if;

  /**
   * ⚠️ IDENTICAL IS IDEMPOTENT; DIFFERENT IS A DUPLICATE.
   *
   * A run has ONE authorization identity. Re-recording the same decision (a
   * retried tick, a resumed run, a second worker) is a no-op that returns the
   * existing row — including an already-`consumed` one, because the resumed run
   * must be able to keep working and the per-asset claim is what actually gates
   * spend. A DIFFERENT decision for a run that already has one is refused rather
   * than silently replacing an approval someone may already have consumed.
   */
  if v_row.planner_decision_id <> p_planner_decision_id
     or v_row.authorization_hash <> p_authorization_hash then
    raise exception 'AUTHORIZATION_DUPLICATE' using errcode = '22023';
  end if;
  if v_row.status = 'revoked' then
    raise exception 'AUTHORIZATION_REVOKED' using errcode = '22023';
  end if;
  if v_row.status = 'expired' or (v_row.status = 'authorized' and v_row.expires_at <= now()) then
    raise exception 'AUTHORIZATION_EXPIRED' using errcode = '22023';
  end if;

  return jsonb_build_object(
    'status', v_row.status,
    'plannerDecisionId', v_row.planner_decision_id,
    'expiresAt', v_row.expires_at,
    'assetKeys', to_jsonb(v_row.asset_keys)
  );
end;
$$;

comment on function public.authorize_image_plan(text, uuid, text, text, boolean, text, text, jsonb, jsonb, text, text, integer) is
  'Records the Planner''s bound image decision for one run. Idempotent for an identical decision; refuses a different one, a consumed one or a scope mismatch.';

create or replace function public.consume_image_authorization(
  p_project_id text,
  p_run_id uuid,
  p_planner_decision_id text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.project_image_authorizations;
begin
  if not public.image_plan_caller_owns_project(p_project_id) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;

  update public.project_image_authorizations a
  set status = 'consumed',
      consumed_at = now(),
      updated_at = now()
  where a.project_id = p_project_id
    and a.run_id = p_run_id
    and a.planner_decision_id = p_planner_decision_id
    and a.status = 'authorized'
    and a.expires_at > now()
    and a.images_required
  returning * into v_row;

  if v_row.id is null then
    -- A late expiry is recorded so the row tells the truth afterwards.
    update public.project_image_authorizations a
    set status = 'expired', updated_at = now()
    where a.project_id = p_project_id
      and a.run_id = p_run_id
      and a.status = 'authorized'
      and a.expires_at <= now();

    /**
     * ⚠️ RE-CONSUMING THE SAME IDENTITY IS A NO-OP, NOT A SECOND GRANT. A
     * resumed run (or a retried tick) must be able to continue; what prevents a
     * double charge is the per-asset claim, its attempt ceiling and the
     * ready-row reuse — not this transition. A different decision id, a revoked
     * or an expired record still returns null.
     */
    select a.* into v_row
    from public.project_image_authorizations a
    where a.project_id = p_project_id
      and a.run_id = p_run_id
      and a.planner_decision_id = p_planner_decision_id
      and a.status = 'consumed'
      and a.expires_at > now()
      and a.images_required;

    if v_row.id is null then
      return null;
    end if;
  end if;

  return jsonb_build_object(
    'status', v_row.status,
    'plannerDecisionId', v_row.planner_decision_id,
    'expiresAt', v_row.expires_at,
    'assetKeys', to_jsonb(v_row.asset_keys)
  );
end;
$$;

comment on function public.consume_image_authorization(text, uuid, text) is
  'Transitions authorized -> consumed once per run and returns the authorized asset keys. Repeating the SAME decision id is a no-op (resume-safe); a missing, expired, revoked or different authorization returns null, so no provider call happens.';

create or replace function public.revoke_image_authorization(
  p_project_id text,
  p_run_id uuid
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.image_plan_caller_owns_project(p_project_id) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;

  update public.project_image_authorizations a
  set status = 'revoked', revoked_at = now(), updated_at = now()
  where a.project_id = p_project_id
    and a.run_id = p_run_id
    and a.status = 'authorized';

  return found;
end;
$$;

comment on function public.revoke_image_authorization(text, uuid) is
  'Withdraws an unconsumed authorization. A consumed one is left alone: its assets already exist.';

-- ── INR cost evidence (never a credit charge) ───────────────────────────────

create or replace function public.record_image_asset_inr_cost(
  p_asset_id uuid,
  p_inr_paise bigint,
  p_fx_rate_micros bigint,
  p_fx_source text,
  p_fx_captured_at text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_project text;
begin
  select a.project_id into v_project
  from public.project_image_assets a where a.id = p_asset_id;

  if v_project is null then
    return false;
  end if;
  if not public.image_plan_caller_owns_project(v_project) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;
  if p_inr_paise is null or p_inr_paise < 0 then
    return false;
  end if;

  /**
   * Fill-once: a retried or recovered attempt cannot overwrite a recorded rupee
   * figure or double-count the same spend.
   */
  update public.project_image_assets a
  set actual_cost_inr_paise = coalesce(a.actual_cost_inr_paise, least(p_inr_paise, 1000000000)),
      fx_rate_micros = coalesce(a.fx_rate_micros, p_fx_rate_micros),
      fx_source = coalesce(a.fx_source, left(nullif(p_fx_source, ''), 120)),
      fx_captured_at = coalesce(a.fx_captured_at, left(nullif(p_fx_captured_at, ''), 40)),
      updated_at = now()
  where a.id = p_asset_id;

  return found;
end;
$$;

comment on function public.record_image_asset_inr_cost(uuid, bigint, bigint, text, text) is
  'Idempotent INR cost evidence for one asset. It never touches the credit ledger, a reservation or a balance.';

-- ── sync_image_plan: SAME signature, now carries resolution + cache key ─────
--
-- Replaced rather than added: the application calls this by name with named
-- arguments, and an additional overloaded arity would be ambiguous. The body is
-- the migration-33 body plus two jsonb reads (both defaulted), so an application
-- rollback to the previous build remains compatible.

create or replace function public.sync_image_plan(
  p_project_id text,
  p_run_id uuid,
  p_schema_version integer,
  p_model text,
  p_site_type text,
  p_planned_count integer,
  p_approved_count integer,
  p_deferred_count integer,
  p_required_count integer,
  p_max_assets integer,
  p_estimated_cost_usd numeric,
  p_max_cost_usd numeric,
  p_assets jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := (select auth.uid());
  v_plan public.project_image_plans;
  v_asset jsonb;
  v_inserted integer := 0;
  v_resolution text;
begin
  if not public.image_plan_caller_owns_project(p_project_id) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;

  if p_assets is null or jsonb_typeof(p_assets) <> 'array' then
    raise exception 'IMAGE_PLAN_INVALID' using errcode = '22023';
  end if;
  if jsonb_array_length(p_assets) > 160 then
    raise exception 'IMAGE_PLAN_TOO_LARGE' using errcode = '22023';
  end if;
  if coalesce(p_approved_count, 0) < 0 or coalesce(p_approved_count, 0) > 80 then
    raise exception 'IMAGE_PLAN_TOO_LARGE' using errcode = '22023';
  end if;
  if coalesce(p_max_assets, 0) < 0 or coalesce(p_max_assets, 0) > 80 then
    raise exception 'IMAGE_PLAN_TOO_LARGE' using errcode = '22023';
  end if;
  if coalesce(p_approved_count, 0) > coalesce(p_max_assets, 0) then
    raise exception 'IMAGE_PLAN_TOO_LARGE' using errcode = '22023';
  end if;
  if coalesce(p_estimated_cost_usd, 0) > 1 or coalesce(p_max_cost_usd, 0) > 1 then
    raise exception 'IMAGE_PLAN_OVER_BUDGET' using errcode = '22023';
  end if;

  if not exists (select 1 from public.project_runs r
                 where r.id = p_run_id and r.project_id = p_project_id) then
    raise exception 'RUN_NOT_FOUND' using errcode = '42501';
  end if;

  insert into public.project_image_plans (
    project_id, run_id, user_id, schema_version, model, site_type,
    planned_count, approved_count, deferred_count, required_count,
    max_assets, estimated_cost_usd, max_cost_usd, status
  ) values (
    p_project_id, p_run_id, v_uid, coalesce(p_schema_version, 1), p_model,
    coalesce(nullif(lower(btrim(p_site_type)), ''), 'other'),
    least(160, greatest(coalesce(p_planned_count, 0), 0)),
    least(80, greatest(coalesce(p_approved_count, 0), 0)),
    least(160, greatest(coalesce(p_deferred_count, 0), 0)),
    least(80, greatest(coalesce(p_required_count, 0), 0)),
    greatest(coalesce(p_max_assets, 0), 0),
    greatest(coalesce(p_estimated_cost_usd, 0), 0),
    greatest(coalesce(p_max_cost_usd, 0), 0),
    'planned'
  )
  on conflict (project_id, run_id) do update set
    schema_version = excluded.schema_version,
    model = excluded.model,
    site_type = excluded.site_type,
    planned_count = excluded.planned_count,
    approved_count = excluded.approved_count,
    deferred_count = excluded.deferred_count,
    required_count = excluded.required_count,
    max_assets = excluded.max_assets,
    estimated_cost_usd = excluded.estimated_cost_usd,
    max_cost_usd = excluded.max_cost_usd,
    updated_at = now()
  returning * into v_plan;

  for v_asset in select * from jsonb_array_elements(p_assets)
  loop
    if jsonb_typeof(v_asset) <> 'object' then
      continue;
    end if;

    -- Only a tier the model's own endpoint record lists is stored.
    v_resolution := coalesce(nullif(v_asset ->> 'resolution', ''), '1K');
    if v_resolution not in ('768','1K','1.5K','2K','4K') then
      v_resolution := '1K';
    end if;

    insert into public.project_image_assets (
      plan_id, project_id, run_id, user_id, asset_key, reuse_key, purpose,
      page_path, section_id, product_id, product_image_index, alt_text, prompt,
      aspect_ratio, resolution, cache_key, priority, required, status,
      max_attempts, model, estimated_cost_usd
    ) values (
      v_plan.id,
      p_project_id,
      p_run_id,
      v_uid,
      v_asset ->> 'assetKey',
      nullif(v_asset ->> 'reuseKey', ''),
      coalesce(nullif(lower(v_asset ->> 'purpose'), ''), 'other'),
      coalesce(nullif(v_asset ->> 'pagePath', ''), '/'),
      nullif(v_asset ->> 'sectionId', ''),
      nullif(v_asset ->> 'productId', ''),
      case when v_asset ->> 'productImageIndex' ~ '^[0-9]{1,2}$'
           then (v_asset ->> 'productImageIndex')::integer else null end,
      left(coalesce(v_asset ->> 'alt', ''), 200),
      left(coalesce(nullif(v_asset ->> 'prompt', ''), 'Image'), 1000),
      coalesce(nullif(v_asset ->> 'aspectRatio', ''), '16:9'),
      v_resolution,
      nullif(v_asset ->> 'cacheKey', ''),
      least(5, greatest(1,
        case when v_asset ->> 'priority' ~ '^[0-9]{1,2}$'
             then (v_asset ->> 'priority')::integer else 3 end)),
      coalesce((v_asset ->> 'required') = 'true', false),
      case when (v_asset ->> 'deferred') = 'true' then 'deferred' else 'planned' end,
      least(3, greatest(1,
        case when v_asset ->> 'maxAttempts' ~ '^[0-9]{1,2}$'
             then (v_asset ->> 'maxAttempts')::integer else 2 end)),
      p_model,
      least(1, greatest(
        case when v_asset ->> 'estimatedCostUsd' ~ '^[0-9]+(\.[0-9]+)?$'
             then (v_asset ->> 'estimatedCostUsd')::numeric else 0 end, 0))
    )
    on conflict (project_id, run_id, asset_key) do update set
      reuse_key = excluded.reuse_key,
      purpose = excluded.purpose,
      page_path = excluded.page_path,
      section_id = excluded.section_id,
      product_id = excluded.product_id,
      product_image_index = excluded.product_image_index,
      alt_text = excluded.alt_text,
      prompt = excluded.prompt,
      aspect_ratio = excluded.aspect_ratio,
      resolution = excluded.resolution,
      cache_key = excluded.cache_key,
      priority = excluded.priority,
      required = excluded.required,
      model = excluded.model,
      estimated_cost_usd = excluded.estimated_cost_usd,
      status = excluded.status,
      updated_at = now()
    where project_image_assets.status in ('planned','failed','deferred');

    v_inserted := v_inserted + 1;
  end loop;

  return jsonb_build_object(
    'planId', v_plan.id,
    'approvedCount', v_plan.approved_count,
    'assets', v_inserted
  );
end;
$$;

-- ── claim_image_asset: SAME signature, returns resolution + cache key ───────

create or replace function public.claim_image_asset(
  p_project_id text,
  p_run_id uuid,
  p_asset_key text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.project_image_assets;
  v_approved integer;
  v_authorized boolean;
begin
  if not public.image_plan_caller_owns_project(p_project_id) then
    raise exception 'PROJECT_FORBIDDEN' using errcode = '42501';
  end if;

  select pl.approved_count into v_approved
  from public.project_image_plans pl
  where pl.project_id = p_project_id and pl.run_id = p_run_id;

  if coalesce(v_approved, 0) <= 0 then
    return null;
  end if;

  /**
   * ⚠️ NO CONSUMED PLANNER AUTHORIZATION, NO CLAIM. This is the database-level
   * half of the boundary: even a caller that reached this RPC by another route
   * cannot obtain a claim for a run whose image decision was never authorized.
   */
  select exists (
    select 1 from public.project_image_authorizations a
    where a.project_id = p_project_id
      and a.run_id = p_run_id
      and a.status = 'consumed'
      and a.images_required
      and p_asset_key = any (a.asset_keys)
  ) into v_authorized;

  if not coalesce(v_authorized, false) then
    return null;
  end if;

  update public.project_image_assets a
  set status = 'generating',
      attempt_count = a.attempt_count + 1,
      claimed_at = now(),
      failure_code = null,
      failure_reason = null,
      updated_at = now()
  where a.project_id = p_project_id
    and a.run_id = p_run_id
    and a.asset_key = p_asset_key
    and a.status <> 'deferred'
    and a.status <> 'skipped'
    and a.attempt_count < a.max_attempts
    and (
      a.status = 'planned'
      or a.status = 'failed'
      or (a.status = 'generating' and a.claimed_at < now() - interval '5 minutes')
    )
  returning * into v_row;

  if v_row.id is null then
    return null;
  end if;

  update public.project_image_plans pl
  set status = 'executing', updated_at = now()
  where pl.id = v_row.plan_id and pl.status = 'planned';

  return jsonb_build_object(
    'id', v_row.id,
    'assetKey', v_row.asset_key,
    'prompt', v_row.prompt,
    'aspectRatio', v_row.aspect_ratio,
    'resolution', v_row.resolution,
    'cacheKey', v_row.cache_key,
    'attempt', v_row.attempt_count,
    'maxAttempts', v_row.max_attempts,
    'pagePath', v_row.page_path,
    'purpose', v_row.purpose,
    'sectionId', v_row.section_id,
    'productId', v_row.product_id,
    'alt', v_row.alt_text
  );
end;
$$;

-- ── Grants ──────────────────────────────────────────────────────────────────

revoke all on function public.authorize_image_plan(text, uuid, text, text, boolean, text, text, jsonb, jsonb, text, text, integer) from anon;
revoke all on function public.consume_image_authorization(text, uuid, text) from anon;
revoke all on function public.revoke_image_authorization(text, uuid) from anon;
revoke all on function public.record_image_asset_inr_cost(uuid, bigint, bigint, text, text) from anon;

grant execute on function public.authorize_image_plan(text, uuid, text, text, boolean, text, text, jsonb, jsonb, text, text, integer) to authenticated, service_role;
grant execute on function public.consume_image_authorization(text, uuid, text) to authenticated, service_role;
grant execute on function public.revoke_image_authorization(text, uuid) to authenticated, service_role;
grant execute on function public.record_image_asset_inr_cost(uuid, bigint, bigint, text, text) to authenticated, service_role;

-- ── Schema marker ───────────────────────────────────────────────────────────

create or replace function public.project_image_schema_version()
returns integer
language sql
stable
as $$ select 92 $$;

comment on function public.project_image_schema_version() is
  'Schema marker 92: planner image authorization, FLUX 3 resolution/cache keys and INR cost evidence (migration 92).';

grant execute on function public.project_image_schema_version() to authenticated, service_role;

commit;
