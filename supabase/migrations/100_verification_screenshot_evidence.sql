-- ═══════════════════════════════════════════════════════════════════════════
-- 100 — VERIFICATION SCREENSHOT EVIDENCE
-- ═══════════════════════════════════════════════════════════════════════════
--
-- WHY THIS EXISTS
--
-- The strongest claim the pipeline could make about a generated site was
-- `structurally_valid`, with `compiled: false, rendered: false, verified: false`
-- set explicitly. A site can pass every static check and still render blank, and
-- the user — not the pipeline — finds out.
--
-- The verification sandbox already installs, builds, starts the runtime and
-- health-checks it. The one missing piece of evidence is what the page actually
-- looked like. This migration adds the storage for that capture.
--
-- WHAT IT DOES NOT DO
--
--   · It does not change any verification outcome. A screenshot is evidence, not
--     a gate: a missing browser stores a reason, never a failure.
--   · It does not touch generation, credits, payments, hosting, runtime or
--     deployment state.
--   · It does not rewrite migration 17, 19 or 97. It is purely additive.
--   · It stores no base64 in a log, an event or a prompt. The image lives in one
--     column on one row, and only the owner can read it.
--
-- ⚠️ THE WRITE IS BEST-EFFORT IN THE APPLICATION. The worker calls the RPC below
-- and ignores a `MIGRATION_REQUIRED` answer, so a deployment that has not applied
-- this migration keeps verifying exactly as it does today — it simply has no
-- screenshot. Nothing fails closed on this feature.
--
-- ⚠️ NOT APPLIED BY AN AGENT. Per AGENTS.md, migrations are an operator action.

-- ── 1. The columns ─────────────────────────────────────────────────────────

alter table public.project_verifications
  add column if not exists screenshot_base64 text,
  add column if not exists screenshot_content_type text,
  add column if not exists screenshot_bytes integer,
  add column if not exists screenshot_reason text,
  add column if not exists screenshot_captured_at timestamptz;

/**
 * ⚠️ THE SIZE CEILING IS ENFORCED IN THE DATABASE, NOT ONLY IN THE APPLICATION.
 * `MAX_SCREENSHOT_BYTES` in `src/lib/sandbox/screenshot.ts` is 1.5 MB of PNG,
 * which is ~2 MB once base64-encoded. The constraint allows a little headroom
 * and still refuses anything that would bloat a row.
 */
alter table public.project_verifications
  drop constraint if exists project_verifications_screenshot_bytes_check;
alter table public.project_verifications
  add constraint project_verifications_screenshot_bytes_check
  check (screenshot_bytes is null or (screenshot_bytes > 0 and screenshot_bytes <= 2097152));

/**
 * ⚠️ AN UNKNOWN CONTENT TYPE IS REFUSED. Today the only capture is a PNG; the
 * constraint exists so a future capture path cannot store something a browser
 * would not render as an image.
 */
alter table public.project_verifications
  drop constraint if exists project_verifications_screenshot_content_type_check;
alter table public.project_verifications
  add constraint project_verifications_screenshot_content_type_check
  check (
    screenshot_content_type is null
    or screenshot_content_type in ('image/png', 'image/jpeg', 'image/webp')
  );

/**
 * ⚠️ A CAPTURE WITHOUT ITS BYTE COUNT IS A LIE. If an image is stored, its size
 * and timestamp are stored with it; the reverse (a reason with no image) is the
 * honest "unavailable" case and is allowed.
 */
alter table public.project_verifications
  drop constraint if exists project_verifications_screenshot_pairing_check;
alter table public.project_verifications
  add constraint project_verifications_screenshot_pairing_check
  check (
    screenshot_base64 is null
    or (
      screenshot_bytes is not null
      and screenshot_content_type is not null
      and screenshot_captured_at is not null
      and screenshot_reason is null
    )
  );

-- ── 2. The write RPC ───────────────────────────────────────────────────────
--
-- A separate, narrowly-scoped function rather than a change to
-- `complete_verification`: that RPC's signature is referenced by the worker and
-- by migration 19's contracts, and widening it would force a coordinated
-- redeploy for a piece of evidence.

create or replace function public.record_verification_screenshot(
  p_verification_id uuid,
  p_lease_token uuid,
  p_base64 text,
  p_content_type text,
  p_bytes integer,
  p_reason text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.project_verifications;
begin
  /**
   * ⚠️ THE LEASE IS THE AUTHORIZATION. Only the tick that currently owns the row
   * may attach evidence to it, so a stale attempt cannot overwrite the capture
   * of the attempt that actually finished.
   */
  select * into v_row
    from public.project_verifications
   where id = p_verification_id
   for update;

  if not found then
    return jsonb_build_object('status', 'not_found');
  end if;

  if v_row.lease_token is distinct from p_lease_token then
    return jsonb_build_object('status', 'lease_lost');
  end if;

  if p_base64 is null then
    /**
     * The honest "no screenshot" case. The reason is bounded and stored so the
     * absence is explained; no image column is touched.
     */
    update public.project_verifications
       set screenshot_reason = left(coalesce(p_reason, 'unavailable'), 200),
           updated_at = now()
     where id = p_verification_id;
    return jsonb_build_object('status', 'recorded', 'captured', false);
  end if;

  update public.project_verifications
     set screenshot_base64 = p_base64,
         screenshot_content_type = p_content_type,
         screenshot_bytes = p_bytes,
         screenshot_reason = null,
         screenshot_captured_at = now(),
         updated_at = now()
   where id = p_verification_id;

  return jsonb_build_object('status', 'recorded', 'captured', true);
end;
$$;

revoke all on function public.record_verification_screenshot(uuid, uuid, text, text, integer, text)
  from public, anon, authenticated;
grant execute on function public.record_verification_screenshot(uuid, uuid, text, text, integer, text)
  to service_role;

-- ── 3. Owner read access ───────────────────────────────────────────────────
--
-- The owner may read the screenshot of their own verification and nobody else's.
-- The service role keeps its existing access; no new grant is made to it because
-- it already holds one on the table.

alter table public.project_verifications enable row level security;

drop policy if exists "project_verifications owner read" on public.project_verifications;
create policy "project_verifications owner read"
  on public.project_verifications
  for select
  to authenticated
  using (user_id = auth.uid());

-- ── 4. Schema marker ───────────────────────────────────────────────────────
--
-- The application reads this to answer "is the screenshot column set installed?"
-- without guessing from an error message.

create or replace function public.verification_screenshot_schema_version()
returns integer
language sql
stable
as $$
  select 100;
$$;

revoke all on function public.verification_screenshot_schema_version() from public, anon;
grant execute on function public.verification_screenshot_schema_version() to authenticated, service_role;

comment on column public.project_verifications.screenshot_base64 is
  'Base64 PNG of the generated site''s first viewport, captured from the healthy sandbox runtime. Evidence only: never a pass/fail gate, never logged.';
comment on column public.project_verifications.screenshot_reason is
  'Why no screenshot exists (no_browser_in_image, browser_failed, capture_too_large, ...). Bounded to 200 chars.';
