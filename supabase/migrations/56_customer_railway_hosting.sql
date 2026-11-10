-- Mavly — customer hosting on Railway, sourced from a private GitHub repository
--
-- Additive only. Historical Vercel/shared/AWS rows keep parsing; every new
-- column is nullable and no row is rewritten or deleted.
--
-- One row per project continues to describe the latest publish attempt
-- (`project_deployments`). Railway identifiers are separate from the Vercel
-- ones, so a legacy row cannot be mistaken for a Railway deployment and a
-- Railway row cannot satisfy a Vercel status read.
--
-- The deployment source is an immutable commit SHA in a private repository that
-- Mavly created for this project. The repository name is server-derived; it is
-- never supplied by a browser, and no customer credential is stored here.
--
-- `custom_domain_id` / `dns_target` / `dns_status` / `certificate_status` let the
-- status read report Railway's own domain verification and certificate state,
-- so a hostname is never called live before the provider says it is.

alter table public.project_deployments
  drop constraint if exists project_deployments_provider_check;

alter table public.project_deployments
  add constraint project_deployments_provider_check
  check (provider in ('vercel', 'shared', 'aws', 'railway'));

-- Railway rows describe themselves through the Railway columns; the legacy
-- Vercel project-name column is not a meaningful value for them.
alter table public.project_deployments
  alter column vercel_project_name drop not null;

alter table public.project_deployments
  add column if not exists railway_project_id text,
  add column if not exists railway_service_id text,
  add column if not exists railway_environment_id text,
  add column if not exists railway_deployment_id text,
  add column if not exists railway_previous_deployment_id text,
  add column if not exists source_repository text,
  add column if not exists source_branch text,
  add column if not exists source_commit_sha text,
  add column if not exists custom_domain_id text,
  add column if not exists dns_target text,
  add column if not exists dns_status text,
  add column if not exists certificate_status text;

comment on column public.project_deployments.railway_project_id is
  'Railway project Mavly created for this Mavly project. Server-derived; never accepted from a browser.';
comment on column public.project_deployments.source_repository is
  'Private GitHub repository (owner/name) holding this project''s generated source. Created by Mavly''s GitHub App for the owner.';
comment on column public.project_deployments.source_commit_sha is
  'The immutable commit Railway deployed. A later push never changes what this row describes.';
comment on column public.project_deployments.custom_domain_id is
  'Railway custom-domain id used for status reads (DNS + certificate).';

-- ── New columns are writable only through the deployment service ────────────
-- Migration 20 revoked table-wide UPDATE and granted an explicit legacy column
-- list. A column added without a grant fails closed with a permission error, so
-- every new column the service patches through the caller's session is granted
-- here. INSERT stays table-wide (a first publish creates the row).
--
grant update (
  railway_project_id,
  railway_service_id,
  railway_environment_id,
  railway_deployment_id,
  railway_previous_deployment_id,
  source_repository,
  source_branch,
  source_commit_sha,
  custom_domain_id,
  dns_target,
  dns_status,
  certificate_status
) on public.project_deployments to authenticated;
comment on column public.project_deployments.certificate_status is
  'Railway certificate state (PENDING/ISSUED/FAILED). A hostname is live only when ISSUED with all DNS records VALID.';

-- Status polling reads by provider, newest first.
create index if not exists project_deployments_provider_status_idx
  on public.project_deployments (provider, status);
