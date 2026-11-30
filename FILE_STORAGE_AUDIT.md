# Mavly File Storage Audit

Date: 2026-11-30
Scope: repository inspection only. No test, build, typecheck, dev server or migration was executed (see `AGENTS.md`).

## 1. What already existed

Mavly did **not** lack file storage. It had four separate, working storage paths and no shared abstraction over them.

### 1.1 Supabase Storage buckets

| Bucket | Created by | Visibility | Limit | Owner of the path |
|---|---|---|---|---|
| `project-attachments` | `73_project_attachments.sql` | **Private** | 8 MB | `project_attachments` row |
| `project-images` | `33_project_image_assets.sql` | **Public-read** | 6 MB | `project_image_assets` row |
| Android artifact bucket | `26_android_builds.sql` | **Private** | build artifact | `project_android_builds` row |
| Customer backup bucket | `62_customer_infrastructure_corrections.sql` | Private (server-only) | operator-configured | backup row |

No other bucket is created by the repository.

### 1.2 Storage-related tables

- `public.project_attachments` — chat attachment metadata: server-derived `storage_path`, MIME, size, kind, extracted text, status.
- `public.project_run_attachments` — immutable run ↔ attachment binding with a unique `(run_id, ordinal)` after migration 74.
- `public.project_image_plans` / `public.project_image_assets` — generated-imagery plan, provider cost, storage path, public URL.
- `public.project_snapshots` / `public.project_snapshot_files` — **database-only** source restore points; no blob traffic.
- `public.project_files` — generated project source text (not binary storage).
- Android build, customer backup, managed-backend and hosting tables that reference Storage objects.
- `storage.buckets` / `storage.objects` (Supabase-managed) with per-feature policies.

### 1.3 Existing flows

**Chat attachments (complete, server-mediated)**
`src/app/api/vcaas/upload/[projectId]/route.ts` → `storeUploadedAttachment` in `src/lib/mavly/attachments.ts`:
1. session + project ownership (`authorizeProjectRequest`),
2. multipart read with a Content-Length cap,
3. `validateAttachment` (extension allowlist, declared MIME, byte signature, executable/video refusal),
4. `extractAttachmentContent` (bounded text extraction),
5. `register_project_attachment` RPC (owner-checked, validates the server-derived path and MIME against the bucket),
6. caller-scoped `storage.upload` into the pending/validated path,
7. `createSignedUrl` (1 hour) for the preview,
8. durable run binding through `bind_project_run_attachments`;
   reads go through `loadRunAttachmentContext`, which re-reads the immutable binding and downloads raster images for vision.

**Generated images (complete)**
`src/lib/images/asset-store.ts` derives `<project_id>/<run_id>/<asset_key>.<ext>` from validated ids, uploads with `upsert: true`, and returns `getPublicUrl`. The run is claimed in the DB before the paid provider call (migration 33/92).

**Android artifacts (complete)**
`src/lib/android/artifact-store.ts` is a service-role-only private bucket wrapper with a strict object-key pattern and 5-minute signed URLs. The browser never receives the bucket or object key.

**Snapshots (complete, no blobs)**
`src/lib/mavly/snapshots.ts` + `restore.ts` persist source text in `project_snapshots`/`project_snapshot_files`. Restore captures the pre-restore state first. No Storage object is involved.

**Customer backups (server-only)**
`src/lib/hosting/customer-database/backup.ts` uploads/reads/removes a private object, verifying checksum before a row says `verified`.

### 1.4 Authentication, ownership and RLS

- Routes use `getCurrentUser()` (`src/lib/supabase/server.ts`), which verifies the session with Supabase Auth.
- Project access is a `public.projects` row for `(project_id, user_id)` read through the caller's RLS client (`src/app/api/vcaas/_shared.ts`).
- Child tables inherit project ownership through `projects` RLS.
- Attachment writes are owner-checked `SECURITY DEFINER` RPCs; direct owner INSERT was removed in migration 74.
- Storage object policies in 73/74 and 33 key on the path's first segment and/or an authoritative metadata row.

### 1.5 Existing limits and validation

- Chat attachments: 8 MB, explicit extension allowlist, MIME + byte signature, no video, no executables, SVG allowed only as text.
- Generated images: 6 MB, PNG/JPEG only, server-derived path.
- Android artifacts: digest/path patterns, no browser-supplied key.
- Signed URL lifetimes: 1 hour (attachments), 5 minutes (Android), image bucket is public-read.
- Cleanup: attachment metadata delete is blocked while a run references it; Storage object delete follows the metadata row; Android artifacts are retention-managed; customer backups have an operator path.
- Rate limits: standalone image generation has a best-effort per-instance window; there is no generic upload rate limit.

## 2. Gaps the requested system exposes

| Requirement | Before this change | Gap |
|---|---|---|
| Centralized storage abstraction | Four feature-specific modules calling `client.storage` directly | No shared service/provider |
| Generic user uploads (documents, audio, video, user-level files) | Chat attachments only (8 MB, no video/audio) | No generic category, no user-level files |
| Signed direct upload | Not used anywhere | No authorization/complete handshake |
| Central metadata registry | Per-feature tables | No cross-feature listing/usage |
| Quotas and usage tracking | None | No quota, no counters |
| Atomic quota admission | None | No transaction/lock |
| Two-phase retryable deletion | Per-feature best effort | No durable `deleting` state |
| Explicit publish/unpublish | Image bucket is public by design | No per-file public copy/revocation |
| Unified listing/preview | Per surface | No paginated generic API |
| Upload rate limit | Image route only | None for generic storage |
| Structured storage observability | Ad hoc | No allowlisted event vocabulary |
| Migration/lifecycle docs | Feature-specific | No unified runbook |

## 3. Existing behaviour that must not change

- `project-attachments`, `project-images` and the Android artifact bucket and their policies.
- `project_snapshots`/`project_snapshot_files` semantics and restore history.
- `project_attachments` / `project_run_attachments` RPCs and the immutable run binding.
- Generated-image claim/complete/cost rows and the planner authorization path.
- Existing object paths: no existing file was moved, renamed or deleted.
- Billing, credits, deployments, hosting and verification code.

## 4. Discovered dependencies (map)

```
chat attachment upload ──> authorizeProjectRequest ──> getCurrentUser + projects RLS
                        ──> validateAttachment/extractAttachmentContent
                        ──> register_project_attachment (SECURITY DEFINER)
                        ──> storage.from('project-attachments')
                        ──> project_run_attachments (run evidence)

generated images ───────> project_image_assets (claim/complete)
                        ──> storage.from('project-images').getPublicUrl

snapshots ──────────────> project_snapshots (no Storage)
android artifacts ──────> service-role client ──> private bucket + signed URL
customer backups ───────> service-role client ──> private bucket + checksum
```

The new unified layer deliberately consumes none of these internal paths; it shares only the session/project-ownership primitives and the Supabase Storage SDK.

## 5. Conclusion

A generic storage layer is additive and safe **only if** it does not move existing objects or rewrite existing policies. The implementation therefore adds a new registry (`storage_objects`), new buckets (`mavly-storage`, `mavly-public`), and new routes, and leaves every existing path untouched. See `FILE_STORAGE_IMPLEMENTATION_REPORT.md` for what was built and `FILE_STORAGE_REMAINING_RISKS.md` for what was intentionally not done.
