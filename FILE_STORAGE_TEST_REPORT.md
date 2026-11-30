# Mavly Unified File Storage — Test Report

Date: 2026-11-30

## 1. Execution status: NOT RUN

`AGENTS.md` contains a non-negotiable verification policy:

> **Agents must not run automated verification of any kind.** This includes `npm test`, any test runner or test file, `npm run lint`, `npx tsc --noEmit`, `npm run build`, `npm run dev`, browser automation, or manual HTTP probes.

The agent therefore **wrote** the unit tests and **statically reviewed** every new file, but did not execute anything. No test, lint, typecheck, build, migration or live request is reported as passing. The human developer must run the commands in §4 before merge.

In particular, the Definition-of-Done item "Automated tests pass" is **not satisfied** by this report.

## 2. Tests written (`tests/storage.test.ts`)

Pure Node `node:test` tests, no database, provider, network, file writes or paid AI call.

### Filename sanitization and paths
- traversal basenames (`../../etc/passwd`, Windows backslashes);
- control characters/unicode/space removal;
- empty and extension-only names;
- length bounding with extension preservation;
- five-segment path shape and `user` segment;
- unsafe user id and unsafe project slug produce no path;
- public path derivation;
- parser rejects traversal, extra segments and leading slash.

### Validation
- real PNG accepted with canonical MIME from the extension;
- PNG renamed `.jpg` rejected on signature;
- executable bytes rejected;
- SVG/HTML/JS refused;
- declared-MIME contradiction refused;
- empty/oversized file refused;
- `generated-assets` accepts images only;
- signature detection for PNG/PDF/executable/unknown.

### Quotas and usage
- fit / insufficient / per-file / invalid-size arithmetic;
- usage RPC projection, category bytes and limit fallbacks.

### Permissions
- owner vs non-owner;
- pending files not downloadable;
- public files readable only when published + ready + URL present;
- publish restricted to asset categories and a ready, private, owned row;
- unpublish requires a published path.

### Listing / metadata
- default and bounded pagination, invalid limit/offset rejection;
- view shape strips internal paths and hides public URLs for private files.

### Preview
- MIME/extension classification;
- quoted CSV fields and escaped quotes;
- CSV row/column bounding;
- valid and invalid JSON preview.

### Errors
- DB token → stable code/status;
- missing-function detection → `MIGRATION_REQUIRED`;
- unknown error → retryable `STORAGE_FAILED`.

### Rate limit
- allow/refuse within a window and recovery after it, using an injected clock.

## 3. Static review performed

The following were inspected by reading the code; this is not execution:

- Migration 95 is additive: two new tables, new buckets, new functions/policies; no `DROP`/`ALTER` of an existing table or bucket, no data deletion.
- RPC grants: `authenticated` can select its own rows and execute owner-checked functions; no direct INSERT/UPDATE/DELETE grant on `storage_objects`.
- Storage policies require an exact metadata row; the private bucket never permits a ready object's delete without a preceding `deleting` state.
- The public bucket's write policy requires the row's own `public_path`, so a hand-chosen object cannot be published.
- Path builder output and the SQL path constraint use the same five-segment rules and filename character class.
- Service layer creates no service-role client; every call uses the caller-scoped client.
- Completion requires `storage.info()`; a signed URL alone cannot mark ready.
- Preview never emits HTML/SVG or an active document on the Mavly origin.
- No existing module was modified.

**Known static uncertainty:** TypeScript compilation has not been run. The implementation was written against the installed `@supabase/storage-js` source (`info`, `createSignedUploadUrl`, `uploadToSignedUrl` are present) and the repository's Next.js 16 async `params` convention, but only `tsc` can confirm it.

## 4. Commands the human developer must run

```bash
# after applying migration 95 in a non-production environment
npm test                          # includes tests/storage.test.ts
npx tsc --noEmit
npm run lint
npm run build
```

Do not run these against production data or a production Supabase project.

## 5. Integration / manual acceptance checklist (not executed)

These require a real Supabase project and the enabled flag. They are not automated here.

### Upload
1. `init` with a valid PNG (signed mode) → 200, upload URL + token; row `pending`.
2. Upload the bytes with `uploadToSignedUrl`.
3. `complete` → `ready`; `usage` increases by the actual size; `download` returns a working URL.
4. `init` then never upload then `complete` → `OBJECT_MISSING`, row `failed`, quota released.
5. Repeat `complete` twice → same `ready` result, no double count.
6. Oversized, SVG and renamed `.jpg` → 4xx with the matching code.
7. Two parallel uploads that together exceed the project quota → at most one succeeds; the other is `PROJECT_QUOTA_EXCEEDED`.
8. `direct` multipart with a valid PDF → `ready` with checksum.

### Authorization
9. User B cannot list, read, download, delete or publish User A's file (404/403).
10. Session-less request → 401.
11. Flag unset → 503 `STORAGE_DISABLED`.

### Public/private
12. Private download works only through a signed URL; no permanent URL exists.
13. Publish a `project-assets` image → public URL renders; private copy still owned.
14. Unpublish → public URL 404/blocked; row private.
15. Publish a `chat-attachments` or `user-uploads` file → `NOT_PUBLISHABLE`.
16. Public bucket upload with a hand-chosen path → denied by RLS.

### Deletion and cleanup
17. Delete a published file → both objects removed, row `deleted`.
18. Simulate a Storage failure on delete → row stays `deleting`, retry completes.
19. Delete twice → idempotent, usage not decremented twice.
20. Expired pending upload (> TTL) → fails and its object is removed on the next init.
21. Project deletion → its `storage_objects` rows cascade; no other project's rows are touched.
22. Snapshot restore still works; generated images/attachments still load.

### Preview
23. PNG/PDF preview URL; text/Markdown/JSON/CSV return data; MP4 returns download-only.
24. A >512 KB text file reports download-only.

## 6. Honest result

- Tests written: yes.
- Tests executed: **no**.
- Tests passing: **unknown / not claimed**.
- Regression behaviour of existing features: **not executed**; preserved by not modifying their files, but that is an argument, not a measurement.
