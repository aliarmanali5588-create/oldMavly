-- Mavly — GitHub App installation lifecycle (migration 81)
--
-- ═══ WHY THIS EXISTS ═════════════════════════════════════════════════════════
--
-- Migration 06 stores each user's OAuth token, but nothing records the state of
-- the GitHub App installation behind that token. A user can suspend the App,
-- remove it, or change its repository selection in GitHub without Mavly ever
-- calling an API. GitHub App webhooks are the authoritative notification of
-- those changes; this migration adds the durable state they update.
--
-- ═══ WHAT IS ADDED ═══════════════════════════════════════════════════════════
--
--   1. `github_app_installations` — one row per installation id, with the
--      account, target, suspension and repository-selection state.
--   2. `github_webhook_events` — one row per X-GitHub-Delivery id. The primary
--      key makes redelivery idempotent: only the first delivery can apply state.
--   3. `github_installation_users` — the owner-derived mapping from an
--      installation to the Mavly users it belongs to. It is derived from the
--      existing `github_connections.github_user_id` (GitHub's immutable user
--      id) and the installation target id, never from a webhook-supplied Mavly
--      user id.
--
-- ⚠️ NO SECRET IS STORED HERE. The webhook secret is server-only; only the
-- SHA-256 of the exact signed body is kept, for audit and deduplication.
-- ⚠️ NO WRITE POLICY FOR authenticated/anon. Only the service-role webhook
-- and reconciliation paths may write these tables.
-- ⚠️ ADDITIVE AND NON-DESTRUCTIVE. Nothing here alters migration 06 or any
-- other existing table, policy or grant.

begin;

-- ── 1. Installation lifecycle state ─────────────────────────────────────────

create table if not exists public.github_app_installations (
  -- GitHub's immutable installation id, from the webhook or the REST API.
  installation_id bigint primary key check (installation_id > 0),
  account_login text,
  account_type text,
  -- The account/user/organization id the installation was granted on.
  target_id bigint check (target_id is null or target_id > 0),
  suspended boolean not null default false,
  repository_selection text check (repository_selection in ('all', 'selected')),
  -- The App client id, metadata only (never a secret).
  app_client_id text,
  updated_at timestamptz not null default now(),
  constraint github_app_installations_account_login_length
    check (account_login is null or char_length(account_login) between 1 and 200),
  constraint github_app_installations_account_type_check
    check (account_type is null or account_type in ('User', 'Organization', 'enterprise'))
);

comment on table public.github_app_installations is
  'Lifecycle state of GitHub App installations as reported by signed webhooks and owner-authenticated reconciliation. No credential is stored here.';
comment on column public.github_app_installations.installation_id is
  'GitHub''s immutable numeric installation id.';
comment on column public.github_app_installations.target_id is
  'The GitHub account id the installation targets; matched against github_connections.github_user_id.';

create index if not exists github_app_installations_target_idx
  on public.github_app_installations (target_id);
create index if not exists github_app_installations_suspended_idx
  on public.github_app_installations (suspended);

alter table public.github_app_installations enable row level security;

drop policy if exists "github_app_installations_select_own" on public.github_app_installations;
create policy "github_app_installations_select_own"
  on public.github_app_installations
  for select
  to authenticated
  using (
    exists (
      select 1 from public.github_connections gc
      where gc.user_id = (select auth.uid())
        and gc.github_user_id = github_app_installations.target_id
    )
    or exists (
      select 1 from public.github_repository_connections grc
      join public.projects p on p.project_id = grc.project_id
      where p.user_id = (select auth.uid())
        and grc.user_id = (select auth.uid())
    )
  );

-- ── 2. Webhook event receipts ───────────────────────────────────────────────

create table if not exists public.github_webhook_events (
  -- GitHub's X-GitHub-Delivery id: unique per delivery, so replay is a no-op.
  delivery_id text primary key
    check (char_length(delivery_id) between 1 and 128),
  event_name text not null
    check (char_length(event_name) between 1 and 80),
  -- SHA-256 of the exact body bytes that were signed. Never the body itself.
  payload_sha256 text not null
    check (payload_sha256 ~ '^[a-f0-9]{64}$'),
  received_at timestamptz not null default now(),
  processed_at timestamptz,
  status text not null default 'received'
    check (status in ('received', 'processed', 'ignored', 'duplicate', 'failed'))
);

comment on table public.github_webhook_events is
  'Append-only receipts of signature-verified GitHub App webhook deliveries. Idempotent by X-GitHub-Delivery; stores a body digest only, never the body or the secret.';

create index if not exists github_webhook_events_received_at_idx
  on public.github_webhook_events (received_at desc);
create index if not exists github_webhook_events_status_idx
  on public.github_webhook_events (status);

alter table public.github_webhook_events enable row level security;

-- No SELECT policy: even the event name and digest are server audit data.
revoke all on public.github_webhook_events from public, anon, authenticated;

-- ── 3. Installation → Mavly user mapping ────────────────────────────────────

create table if not exists public.github_installation_users (
  installation_id bigint not null
    references public.github_app_installations (installation_id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  -- How the mapping was established: 'connection' from github_connections,
  -- 'reconciliation' from the owner-authenticated installations API.
  mapping text not null default 'connection'
    check (mapping in ('connection', 'reconciliation')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (installation_id, user_id)
);

comment on table public.github_installation_users is
  'Owner-derived mapping between a GitHub App installation and the Mavly users it belongs to. Written only by the trusted webhook/reconciliation path.';

create index if not exists github_installation_users_user_idx
  on public.github_installation_users (user_id);
create index if not exists github_installation_users_mapping_idx
  on public.github_installation_users (mapping);

alter table public.github_installation_users enable row level security;

drop policy if exists "github_installation_users_select_own" on public.github_installation_users;
create policy "github_installation_users_select_own"
  on public.github_installation_users
  for select
  to authenticated
  using ((select auth.uid()) = user_id);

-- ── 4. Grants: owner reads, service role writes ─────────────────────────────

revoke all on public.github_app_installations from public, anon, authenticated;
revoke all on public.github_installation_users from public, anon, authenticated;

grant select on public.github_app_installations to authenticated;
grant select on public.github_installation_users to authenticated;
grant all on public.github_app_installations to service_role;
grant all on public.github_webhook_events to service_role;
grant all on public.github_installation_users to service_role;

commit;
