-- ═══════════════════════════════════════════════════════════════════════════════
-- 67 — IMAGE-GENERATION TELEMETRY FOR THE TWO-MODEL REGISTRY
-- ═══════════════════════════════════════════════════════════════════════════════
--
-- WHY THIS EXISTS
--
-- Mavly runs exactly two models: FLUX.2 Klein 4B for image generation and
-- Claude Opus 5.5 for engineering. The admin surfaces could already read the
-- engineering half — `project_runs` carries tokens and provider-reported cost —
-- but the image half had NO admin aggregate at all. The dashboard therefore had
-- no honest way to show image requests, and the only thing available to fill
-- that space was mock data.
--
-- This migration adds one read-only aggregate over the rows migration 33
-- already writes (`project_image_plans` / `project_image_assets`). It adds no
-- table, no column and no write path: the image stage keeps recording exactly
-- what it records today.
--
-- ⚠️ IMAGE USAGE IS NOT TEXT USAGE. An image asset has no prompt/completion
-- token split that means anything comparable to a chat completion; it has an
-- output image and a provider cost. This function returns images and cost, and
-- deliberately returns NO token figures, so no caller can add them to Claude's
-- token totals and present the sum as one metric.
--
-- ⚠️ COST IS PROVIDER-REPORTED OR UNKNOWN. `project_image_assets.cost_known`
-- is written true only when the provider returned a cost; a timeout leaves it
-- false with a null cost. Those rows are counted as unknown, never as $0.00.
--
-- ⚠️ FAILS SOFT WHEN MIGRATION 33 IS ABSENT. A deployment that never enabled
-- image planning has no asset table. The function reports
-- `available: false` instead of raising, so the admin page can say "image
-- telemetry is not installed on this deployment" rather than showing an error
-- or, worse, a zero that reads as "no images were generated".
--
-- Additive and non-destructive. Safe to apply while the previous application
-- version is still deployed.

begin;

create or replace function public.admin_image_usage(p_period text default '30d')
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := now();
  v_start timestamptz;
  v_assets_exists boolean;
  v_result jsonb;
begin
  if not public.current_user_is_admin() then
    raise exception 'admin_image_usage: not authorized' using errcode = '42501';
  end if;

  if p_period is null or p_period not in ('7d', '30d', '3m', 'ytd') then
    raise exception 'admin_image_usage: invalid period' using errcode = '22023';
  end if;

  -- Same Asia/Kolkata calendar authority the other admin aggregates use, so
  -- the image figures and the run figures describe the same window.
  select w.start_at, w.end_at
    into v_start, v_now
    from public.admin_reporting_window(p_period, v_now) w;

  v_assets_exists := to_regclass('public.project_image_assets') is not null;

  if not v_assets_exists then
    return jsonb_build_object(
      'available', false,
      'reason', 'migration_33_not_applied',
      'window', jsonb_build_object('start', v_start, 'end', v_now),
      'models', '[]'::jsonb,
      'summary', jsonb_build_object(
        'requests', 0,
        'ready', 0,
        'failed', 0,
        'deferred', 0,
        'costUsd', 0,
        'costKnownAssets', 0,
        'costUnknownAssets', 0
      )
    );
  end if;

  with assets as (
    select
      a.model,
      a.status,
      a.cost_known,
      a.actual_cost_usd
    from public.project_image_assets a
    where a.created_at >= v_start and a.created_at < v_now
  )
  select jsonb_build_object(
    'available', true,
    'reason', null,
    'window', jsonb_build_object('start', v_start, 'end', v_now),
    'summary', jsonb_build_object(
      'requests', count(*),
      'ready', count(*) filter (where status = 'ready'),
      'failed', count(*) filter (where status = 'failed'),
      'deferred', count(*) filter (where status in ('deferred', 'skipped')),
      'costUsd', coalesce(sum(actual_cost_usd) filter (where cost_known), 0),
      'costKnownAssets', count(*) filter (where cost_known),
      'costUnknownAssets', count(*) filter (where not cost_known)
    ),
    'models', coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'model', grouped.model,
            'requests', grouped.requests,
            'ready', grouped.ready,
            'failed', grouped.failed,
            'costUsd', grouped.cost_usd,
            'costKnownAssets', grouped.cost_known_assets,
            'costUnknownAssets', grouped.cost_unknown_assets
          ) order by grouped.requests desc, grouped.model asc
        )
        from (
          select
            coalesce(nullif(assets.model, ''), 'unknown') as model,
            count(*) as requests,
            count(*) filter (where assets.status = 'ready') as ready,
            count(*) filter (where assets.status = 'failed') as failed,
            coalesce(sum(assets.actual_cost_usd) filter (where assets.cost_known), 0) as cost_usd,
            count(*) filter (where assets.cost_known) as cost_known_assets,
            count(*) filter (where not assets.cost_known) as cost_unknown_assets
          from assets
          group by coalesce(nullif(assets.model, ''), 'unknown')
        ) grouped
      ),
      '[]'::jsonb
    )
  )
  into v_result
  from assets;

  return v_result;
end;
$$;

comment on function public.admin_image_usage(text) is
  'Admin-only image-generation aggregate over project_image_assets. Reports images and provider-reported cost only — no text-token figures, because an image asset has none that are comparable to a chat completion.';

revoke all on function public.admin_image_usage(text) from public, anon;
grant execute on function public.admin_image_usage(text) to authenticated, service_role;

commit;
