# Mavly Unified File Storage — Implementation Report

Date: 2026-11-30
Status: implemented, **not executed/verified**. The repository policy in `AGENTS.md` forbids agents from running tests, lint, typecheck, build, dev servers or browser probes. Nothing below is claimed to have passed. See `FILE_STORAGE_TEST_REPORT.md`.

## 1. Architecture

```
Browser
  │  POST /api/storage/upload/init          → reservation + (optional) signed upload URL
  │  PUT  <Supabase signed upload URL>      → bytes (browser → Storage)
  │  POST /api/storage/upload/complete      → info() + quota commit
  │  POST /api/storage/upload/direct        → server-mediated multipart alternative
  │  GET  /api/storage/files[…]/download    → short-lived signed URL
  │  POST …/publish | …/unpublish           → explicit private↔public copy
  │  DELETE /api/storage/files/{id}         → two-phase, retryable deletion
  ▼
src/app/api/storage/*  (session + per-instance limit + envelope)
  ▼
src/lib/storage/storage-service.ts
  ├── storage-validation.ts   allowlist + signature check (pure)
  ├── storage-paths.ts        five-segment server-derived path (pure)
  ├── storage-permissions.ts  access predicates (pure)
  ├── storage-preview.ts      safe preview policy (pure)
  ├── storage-quotas.ts       quota math / usage projection (pure)
  ├── storage-metadata.ts     view + pagination (pure)
  ├── storage-errors.ts       stable codes / HTTP mapping (pure)
  ├── storage-provider.ts     provider contract
  └── supabase-storage-provider.ts  the only Storage SDK adapter
  ▼
public.storage_objects + owner-checked SECURITY DEFINER RPCs (migration 95)
  ▼
mavly-storage (private)         mavly-public (public-read, explicit publish only)
```

There is **one** provider and **one** service. No business logic calls `client.storage` outside `supabase-storage-provider.ts`. No service-role client is created: the caller's own RLS client is passed in, so RLS and the RPC owner checks both apply.

## 2. Storage categories and paths

| Category | Purpose | Project required | Publisable |
|---|---|---|---|
| `user-uploads` | library files owned by the user | no | no |
| `generated-assets` | AI binary assets (images only) | yes | yes |
| `chat-attachments` | generic private conversation files | yes | no |
| `project-assets` | assets used by a generated app | yes | yes |
| `public-assets` | explicitly published copies | yes | yes |

Path (physical, server-derived):

```
{user_id}/{project_id|user}/{category}/{file_id}/{sanitized_filename}
```

- `user_id` is the verified session id.
- `project_id` is an owned routable project slug, or the literal `user`.
- `file_id` is a server-minted UUID.
- filename is reduced to `[A-Za-z0-9._-]`, must start alphanumeric, ≤ 180 chars.
- Migration 95 enforces the shape in SQL; the Storage policy also requires the metadata row.

The public copy is `{user_id}/{project_id|user}/public-assets/{file_id}/{filename}`; the browser never supplies it.

## 3. API introduced

All routes require a verified session, return `{ ok, data }` or `{ ok:false, error, code, data:null, retryable }` with `cache-control: private, no-store`, and are disabled unless `MAVLY_FILE_STORAGE_ENABLED` is truthy.

| Method | Route | Behaviour |
|---|---|---|
| POST | `/api/storage/upload/init` | Validates name/MIME/size/category, reserves quota, optionally returns a signed upload URL. Rate-limited 30/min/user. |
| POST | `/api/storage/upload/complete` | Reads Storage's own object record, verifies existence/size, commits the real size. Idempotent. |
| POST | `/api/storage/upload/direct` | Multipart, byte-signature validated, server writes through the caller's client. |
| GET | `/api/storage/files` | Paginated owner list (`limit` 1–100, `offset`), filters `projectId`, `category`, `status`. |
| GET | `/api/storage/files/{id}` | Owner metadata. |
| GET | `/api/storage/files/{id}/download` | 60–900 s signed URL (default 300). |
| GET | `/api/storage/files/{id}/preview` | Image/PDF signed URL; text/Markdown/JSON/CSV bounded data; others download-only. |
| DELETE | `/api/storage/files/{id}` | Two-phase delete; re-calling resumes cleanup. |
| POST | `/api/storage/files/{id}/publish` | Copies a ready asset into the public bucket. |
| POST | `/api/storage/files/{id}/unpublish` | Removes the public copy, then resets visibility. |
| GET | `/api/storage/usage[?projectId=]` | Owner usage snapshot with central limits. |

Route guards live in `src/app/api/storage/_shared.ts`: config check → verified user → caller-scoped client → per-instance rate limit.

## 4. Database changes (migration 95)

New objects only; no existing table, bucket, policy or row is modified.

- `public.storage_settings` — one service-managed row: `max_file_bytes` (25 MB default), `user_quota_bytes` (1 GiB), `project_quota_bytes` (512 MiB), `max_objects_per_project` (2000), `pending_upload_ttl` (24 h), optional per-category byte limits. Readable by authenticated users; writable only outside the application (service role / operator).
- `public.storage_objects` — the registry: id, owner, optional project, bucket, path, filename, MIME, size, category, visibility, status (`pending|ready|failed|deleting|deleted`), scan status, checksum, public path/URL, metadata, timestamps. Constraints enforce the path shape, unique object path, public-field consistency, size bounds. Indexes on owner, project, category, status and combinations.
- RLS: owner SELECT, plus READY public metadata; **no INSERT/UPDATE/DELETE policy or grant** for authenticated.
- RPCs (SECURITY DEFINER, owner-checked):
  `reserve_storage_object`, `complete_storage_object`, `fail_storage_object`,
  `expire_storage_objects`, `begin_storage_delete`, `complete_storage_delete`,
  `authorize_storage_publish`, `complete_storage_publish`, `revoke_storage_publish`,
  `storage_usage`, plus helpers `storage_caller_owns_project`, `storage_accounted_bytes`
  and marker `storage_schema_version() = 95`.
- Buckets: `mavly-storage` (private, 25 MB, explicit MIME allowlist) and `mavly-public` (public-read, same allowlist).
- `storage.objects` policies for those two buckets: owner SELECT/INSERT/DELETE keyed to an exact metadata row; insert requires a `pending` row (private) or an authorized `public_path` (public); delete requires `deleting` (private) or the published row (public). Public bucket read is public by bucket configuration only.

### Quota race-safety

`reserve_storage_object` takes `pg_advisory_xact_lock` on the user, sums `pending|ready|deleting` bytes, and inserts the pending row in the same transaction. `complete_storage_object` takes the same lock, excludes its own row, re-checks the real size and marks the row failed on overflow. Concurrent reservations therefore see each other; a repeated completion cannot double-charge; an abandoned reservation expires and is released.

Blocked/deducted states:

| Transition | Bytes counted |
|---|---|
| `pending` | yes |
| `ready` | yes |
| `deleting` | yes (object still exists) |
| `failed` | no |
| `deleted` | no |

## 5. Security controls

1. **Session, then ownership.** `getCurrentUser()` verifies the token; every RPC re-checks `projects` ownership (or derives owner = `auth.uid()` for user-level files).
2. **No service role.** Confined to existing modules, unchanged.
3. **Paths are server-derived.** No browser bucket, path, file id or public URL. SQL re-validates the shape; the first segment is the policy boundary.
4. **Allowlist, not an MIME claim.** Extension → canonical MIME → family; byte signature checked on every server-mediated upload and on `complete` via Storage metadata/size. SVG/HTML/JS/executables rejected.
5. **Quota is transactional**, not a client check.
6. **A signed URL is not success.** Completion requires `info()` to prove the object and commits its actual size.
7. **Private by default.** Downloads are short-lived signed URLs (60–900 s). Publishing is a separate owner-only copy; unpublish removes the object before clearing state.
8. **Deletion is two-phase and retryable.** `deleting` keeps usage truthful; the Storage delete policy only permits deleting rows; a retry resumes.
9. **Preview is inert.** No untrusted HTML/SVG is rendered on Mavly's origin; text is returned as data; images/PDFs come from another origin via signed URL.
10. **No secret in responses or logs.** `getPublicUrl` is used only for deliberately published copies; events are allowlisted and never include URLs, tokens, paths or filenames.

## 6. Frontend

No workspace UI was added and no existing UI was redesigned. The copied chat attachment composer remains the visible upload surface and is untouched. The generic API is available for a dedicated file-manager UI; see the remaining-risks document for why adding one was out of scope.

## 7. Integration with existing features

| Feature | Status |
|---|---|
| Chat attachments | **Unchanged and still working by construction** (no shared file modified). New generic category exists, but the proven attachment path was not rewired. |
| Generated images | Unchanged (public image bucket and planner authorization untouched). |
| Snapshots | Unchanged (database-only; storage cleanup never touches them). |
| Project deletion | Unchanged. `storage_objects.project_id` cascades the new rows; no existing deletion code changed. |
| Credits / billing | Untouched. Storage usage is not a credit or charge. |
| Deployment / hosting / verification | Untouched. |

## 8. Files changed

### Added

- `supabase/migrations/95_project_file_storage.sql`
- `src/lib/storage/storage-types.ts`
- `src/lib/storage/storage-paths.ts`
- `src/lib/storage/storage-validation.ts`
- `src/lib/storage/storage-quotas.ts`
- `src/lib/storage/storage-permissions.ts`
- `src/lib/storage/storage-metadata.ts`
- `src/lib/storage/storage-preview.ts`
- `src/lib/storage/storage-config.ts`
- `src/lib/storage/storage-rate-limit.ts`
- `src/lib/storage/storage-log.ts`
- `src/lib/storage/storage-errors.ts`
- `src/lib/storage/storage-provider.ts`
- `src/lib/storage/supabase-storage-provider.ts`
- `src/lib/storage/storage-service.ts`
- `src/app/api/storage/_shared.ts`
- `src/app/api/storage/upload/init/route.ts`
- `src/app/api/storage/upload/complete/route.ts`
- `src/app/api/storage/upload/direct/route.ts`
- `src/app/api/storage/files/route.ts`
- `src/app/api/storage/files/[id]/route.ts`
- `src/app/api/storage/files/[id]/download/route.ts`
- `src/app/api/storage/files/[id]/preview/route.ts`
- `src/app/api/storage/files/[id]/publish/route.ts`
- `src/app/api/storage/files/[id]/unpublish/route.ts`
- `src/app/api/storage/usage/route.ts`
- `tests/storage.test.ts`
- `FILE_STORAGE_AUDIT.md`, `FILE_STORAGE_IMPLEMENTATION_REPORT.md`, `FILE_STORAGE_TEST_REPORT.md`, `FILE_STORAGE_OPERATIONS_GUIDE.md`, `FILE_STORAGE_REMAINING_RISKS.md`

### Modified

- `.env.example` — documented `MAVLY_FILE_STORAGE_ENABLED` (blank/off).
- `MAVLY_CLEAN_BASELINE.md` — the "generic uploads are not implemented" limitation was
  corrected to describe this additive, off-by-default layer and its non-integration with
  attachments/images/snapshots.

No existing runtime source file was edited.
