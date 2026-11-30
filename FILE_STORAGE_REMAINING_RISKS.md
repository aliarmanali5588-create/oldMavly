# Mavly Unified File Storage — Remaining Risks and Deliberate Exclusions

Date: 2026-11-30

This document is intentionally blunt. The feature is **not** production-verified; `AGENTS.md` forbids the agent from running tests, typecheck, build, dev server, migrations or HTTP probes. Everything below remains open.

## 1. Verification risk (highest)

- `tests/storage.test.ts` was written but **never executed**.
- `tsc`, ESLint and `next build` were **not run**. Type errors are possible, especially around the untyped Supabase RPC results and Next 16 route signatures.
- Migration 95 was **not applied** to any database. SQL syntax, constraint interaction and policy behaviour are statically reviewed only.
- No real signed upload, completion, quota race, publish/unpublish, deletion retry or preview was exercised.
- No assertion should be read as "tested" until the commands in `FILE_STORAGE_TEST_REPORT.md` run and pass.

## 2. Deliberately not implemented

### 2.1 Chat attachments were not rewired
The existing attachment pipeline (8 MB, extraction, immutable run binding, migration 74 RPCs) is proven and security-sensitive. Rewiring it to a brand-new, untested layer would risk breaking generation evidence and conversation history. New generic files use the new service; **existing chat attachments still use their own path**.

Consequence: the Definition-of-Done line "chat attachments use the unified storage service" is **not met**. The smallest safe next step is to make `storeUploadedAttachment` call the new provider interface while keeping migration 74's metadata and run binding unchanged, then run the attachment regression suite.

### 2.2 Generated images were not migrated
`project-images` is public-read by design for generated site imagery and has its own planner authorization (migration 92), cost accounting and bucket. Moving it would invalidate existing URLs and public content. The generic layer does not touch it.

### 2.3 No frontend file manager
No workspace UI was added. The visible composer remains the existing attachment UI. The generic API has no browser surface yet, so "frontend upload and file management work" is **not met**. Adding a file panel is a UI task with its own design review.

### 2.4 No malware scanner
There is no scanning provider. `scan_status` is always `not_required`; the application never says "clean". High-risk active content (SVG, HTML, JS, executables, archives) is refused outright. Any future scanner needs a real provider, a quarantine state and a re-scan path.

### 2.5 No background cleanup worker
Expiry runs only when an owner starts another upload; failed deletions retry only when the owner calls DELETE again. There is no scheduled sweeper for:
- pending objects of users who never return (their quota reservation is released at their next upload, but the bytes may persist until then);
- `deleting` rows whose owner never retries;
- Storage objects orphaned by project deletion;
- abandoned `mavly-public` objects.

A scheduled, service-role cleanup would require extending the confined service-role boundary (`src/lib/supabase/worker.ts`), which is a security-invariant change and needs explicit review.

### 2.6 No reference tracking or deduplication
`storage_objects` is a registry, not a reference graph. Deleting a file that a generated app's `preview.html` or code references will break that app; nothing detects or blocks it. Conversely, identical bytes are stored twice. Shared-asset retention ("never delete a file just because one reference was removed") is **not** implemented because there are no references to count.

### 2.7 No snapshot or existing-bucket migration
Snapshots remain database text. No existing object was moved between buckets. There is no import of existing attachment/image objects into `storage_objects`. Consequently, generic listing/usage shows only files uploaded through the new API, not the historical 8 MB attachments or generated images.

## 3. Security risks

1. **Signed uploads are not byte-inspected.** For a `signed` upload the server validates the filename, extension, declared MIME and declared size before issuing a token, and after upload trusts Storage's recorded size/content type. A malicious client can upload non-image bytes under an allowed extension. Private files are not rendered by Mavly. Publishing such a file could serve attacker-controlled bytes from the public bucket with an image/PDF content type. Browsers should not execute it as HTML, but content-sniffing policy is provider-dependent.
   - Smallest safe change: require a byte-level re-validation (download and sniff, or a scanner) before `authorize_storage_publish`, or restrict publication to `metadata.mode = 'server'` uploads whose SHA-256 the server computed. Neither is implemented.
2. **Public means public.** A published URL is unguessable but permanent until unpublish; cached copies may survive revocation in browsers/CDNs. Do not publish secrets or personal documents.
3. **Public metadata is readable by any authenticated user.** The RLS policy allows `visibility='public' AND status='ready'` metadata to be selected (no object path is returned by the API view). This is intentional for public assets but does expose public row existence, owner id and size to signed-in users.
4. **Per-instance rate limit.** The 30/60/120-per-minute windows are process-local; multiple instances multiply them. Quota is the durable limit.
5. **HTTP status of quota exhaustion is 413.** Clients must read `code`, not only the status.
6. **Signed upload token lifetime** is fixed by Supabase Storage at 2 hours; the row's pending TTL (24 h) is the server-side completion window. A token cannot be shortened by this code.
7. **Checksum coverage.** Server-mediated uploads store a SHA-256 the server computed. Signed uploads store `null` unless the client sends a digest, which is untrusted.
8. **Signed-upload URL minting relies on Storage enforcing the insert policy.** The code calls `createSignedUploadUrl` with the caller's own client after creating a `pending` row. Supabase documents that this operation requires Storage `insert` permission; if that enforcement ever changed, a signed-in caller could request a token for a path outside their own pending row. Paths are still server-derived by this API, but the provider assumption is not tested here.
9. **No encryption beyond the provider.** Files are protected by Supabase Storage access control and provider encryption; there is no application-level envelope encryption for generic files (unlike project secrets or database references).

## 4. Provider limitations

- Supabase Storage only; the provider interface has a single implementation, so "swap providers" is a contract, not a tested capability.
- `info()` is used as existence/size proof; it does not hash bytes.
- No native cross-bucket copy is used: publish downloads and re-uploads, which is memory- and bandwidth-bound for 25 MB files.
- No server-side range reads, so text preview of a large file is refused rather than streamed.
- Public bucket URLs are direct provider URLs; Mavly does not proxy or authenticate them.
- No object versioning, tags, lifecycle rules or server-side virus scanning in this repository.

## 5. Operational dependencies

- Migration 95 must be applied before the flag is enabled; otherwise routes fail closed with `MIGRATION_REQUIRED`.
- Supabase project Storage must allow 25 MB objects and the bucket MIME allowlist must stay in step with `storage-validation.ts`.
- The `storage_settings` row is the only quota source; an operator must update it with a privileged session. The application has no admin UI for it.
- Expiry depends on user activity; without a worker, dormant accounts retain orphan bytes.
- Project deletion is unchanged: DB rows cascade, **Storage objects remain**. An operator should review `mavly-storage` objects after project deletion until a cleanup worker exists.

## 6. Product / correctness risks

- Offset pagination can skip or repeat rows when files are inserted concurrently; there is no cursor.
- `listFiles` with no `projectId` returns all of the user's generic files, including project files; there is no `projectId IS NULL` filter.
- Rate-limit memory is bounded opportunistically; a very large multi-tenant process can still grow it between cleanups.
- Deletion and upload are not a single database+Storage transaction. Compensation is best effort; a crash between the object write and the completion RPC leaves a pending row that expires, and a crash between object deletion and the DB transition leaves a `deleting` row that retries.
- Publishing a file and immediately unpublishing has no in-flight lock; two concurrent publishes could both copy, but the deterministic public path makes the second upload conflict (`upsert: false`) and the second revokes. Concurrent unpublish + delete is not specially coordinated.
- The `chat-attachments` category in the new API is separate from the real attachment table; using it creates a generic file with no run binding. It must not be presented as a chat attachment.

## 7. Missing tests (integration)

Not run, and not automatable without a test Supabase project: RLS cross-user/cross-project access, signed URL expiry, concurrent quota reservation, Storage delete failure/retry, publish/unpublish object removal, expiration cleanup, project-deletion cascade, and regression of attachments/images/snapshots. The manual checklist is in `FILE_STORAGE_TEST_REPORT.md` §5.

## 8. Suggested next steps (smallest safe order)

1. Run `npm test`, `npx tsc --noEmit`, `npm run lint`, `npm run build`; fix what they report.
2. Apply migration 95 in staging and execute the manual checklist.
3. Decide the signed-upload publication policy (byte re-validation vs server-only publication) before allowing public assets in production.
4. Add a scheduled cleanup worker inside the existing confined worker boundary for expired/deleting/orphaned objects.
5. Integrate chat attachments through the provider interface without changing migration 74 semantics.
6. Add the workspace file-manager UI.
