# Mavly Unified File Storage — Operations Guide

Date: 2026-11-30

## 1. What this feature is

An additive generic storage layer for files that are not chat attachments, generated site imagery, Android artifacts or database snapshots. It uses the existing Supabase project, the existing session/ownership model and two new buckets. It does **not** replace or migrate any existing storage path.

## 2. Enablement

1. Apply `supabase/migrations/95_project_file_storage.sql` in a non-production environment first. It creates:
   - `public.storage_settings` (one row),
   - `public.storage_objects`,
   - the owner-checked RPCs and `storage_schema_version() = 95`,
   - the `mavly-storage` (private) and `mavly-public` (public-read) buckets and their policies.
2. Set the server-only flag:

```bash
MAVLY_FILE_STORAGE_ENABLED=true
```

3. Restart the app. No additional key is required: the feature uses the caller's existing Supabase session and the anon key. **Do not** add a service-role key for storage.

With the flag unset, every `/api/storage/*` route returns `503 STORAGE_DISABLED` and existing features are unaffected.

### Schema preflight

```sql
select public.storage_schema_version();   -- 95
select id, public, file_size_limit, allowed_mime_types
from storage.buckets where id in ('mavly-storage', 'mavly-public');
```

If the migration is missing, routes answer `503 MIGRATION_REQUIRED` (detected from the missing function/table, not a guessed success).

## 3. Bucket configuration

| Bucket | Public | Limit | Used for |
|---|---|---|---|
| `mavly-storage` | no | 25 MB | every new upload, private |
| `mavly-public` | **yes** | 25 MB | only an explicit publish copy |

Allowed MIME types (both buckets; keep in step with `src/lib/storage/storage-validation.ts`):

```
image/png, image/jpeg, image/webp, image/gif,
application/pdf, text/plain, text/markdown, text/csv, application/json,
application/vnd.openxmlformats-officedocument.wordprocessingml.document,
application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,
video/mp4, video/webm, audio/mpeg, audio/wav, audio/mp4
```

SVG, HTML, JavaScript, archives, executables and unknown formats are refused by the application even if a bucket policy would allow them. Do not broaden the allowlist without adding a sanitizer/scanner and an isolated delivery path.

Bucket names are code constants, not environment variables. Changing them requires a migration and a code change.

## 4. Quotas and limits

Central configuration is the single `public.storage_settings` row. The application reads it for display; the RPCs enforce it.

| Column | Default | Meaning |
|---|---|---|
| `max_file_bytes` | 26214400 (25 MB) | per-file ceiling |
| `user_quota_bytes` | 1073741824 (1 GiB) | all accounted bytes for one user |
| `project_quota_bytes` | 536870912 (512 MiB) | accounted bytes for one project |
| `max_objects_per_project` | 2000 | pending + ready + deleting rows |
| `pending_upload_ttl` | 24 hours | abandoned reservation lifetime |
| `category_limits` | `{}` | optional `{"project-assets": 104857600}` byte caps |

Example change (operator/service-role session, never the app):

```sql
update public.storage_settings
set project_quota_bytes = 268435456,       -- 256 MiB
    category_limits = '{"project-assets": 134217728}'::jsonb,
    updated_at = now()
where id;
```

There is no write policy or grant for `authenticated`, so a browser cannot change a limit.

### Accounting rules

- Counted: `pending`, `ready`, `deleting`.
- Not counted: `failed`, `deleted`.
- Admission is serialized per user with a transaction-scoped advisory lock.
- Completion re-checks the **actual** object size; an over-quota completion marks the row failed and raises.
- Repeating a completion is idempotent and never double-charges.

Storage usage is **not** a credit, invoice or billing quantity.

## 5. Lifecycle and cleanup

| State | Meaning | Who moves it |
|---|---|---|
| `pending` | reserved, bytes not yet verified | `reserve_storage_object` |
| `ready` | object verified, size committed | `complete_storage_object` |
| `failed` | upload/verification failed, quota released | `fail_storage_object`, expiry, quota overflow |
| `deleting` | deletion requested, object may still exist | `begin_storage_delete` |
| `deleted` | object removal confirmed | `complete_storage_delete` |

### Expired uploads

Every `init`/`direct` call runs the owner-scoped `expire_storage_objects()` and then, if any row expired, best-effort removes up to 20 orphaned private objects through the normal two-phase delete. There is no background scheduler for this feature; expiry is driven by user activity.

### Retryable deletion

`DELETE /api/storage/files/{id}`:
1. `deleting`,
2. remove private object,
3. remove public copy (if published),
4. `deleted`.

If step 2–3 fails, the response is `503 DELETION_FAILED` and the row stays `deleting`, still counted. Calling DELETE again resumes. Never mark such a row deleted manually; retry the request.

### Project deletion

`storage_objects.project_id` references `projects(project_id) on delete cascade`. Existing project-deletion code is unchanged; new rows disappear with the project. Their Storage objects are **not** removed by that cascade — see remaining risks. Snapshots, attachments and generated images are untouched.

## 6. Monitoring

Structured events (`[storage] {json}`; allowlisted fields only):

| Event | When | Alert idea |
|---|---|---|
| `storage.upload_initiated` | reservation accepted | volume baseline |
| `storage.upload_completed` | object verified | success rate |
| `storage.upload_failed` | missing object / authorization failure | spike indicates Storage/RLS problem |
| `storage.download_authorized` | signed URL minted | volume |
| `storage.download_denied` | ownership/permission refusal | probe attempt |
| `storage.file_deleted` | deletion confirmed | baseline |
| `storage.delete_failed` | object removal failed | alert: retry backlog |
| `storage.cleanup_retry` | public copy remains | alert with `delete_failed` |
| `storage.quota_exceeded` / code `QUOTA_EXCEEDED` | admission refused | product signal |
| `storage.file_rejected` | validation refusal | abuse signal, by code |
| `storage.publish_changed` | public/private transition | audit |

Never logged: signed URLs, tokens, service keys, authorization headers, storage paths, filenames, file contents. Derived metrics: success rate, failure rate, average size (`sizeBytes`), pending count and bytes from `storage_usage`.

## 7. Troubleshooting

| Symptom | Likely cause | Action |
|---|---|---|
| `503 STORAGE_DISABLED` | `MAVLY_FILE_STORAGE_ENABLED` unset | set it, restart |
| `503 MIGRATION_REQUIRED` | migration 95 missing | apply it, verify `storage_schema_version()` |
| `403 FORBIDDEN` | not the owner; project not owned | verify `projects` row for `(project_id, user_id)` |
| `413 QUOTA_EXCEEDED` / `PROJECT_QUOTA_EXCEEDED` | real limit reached | delete files or raise the settings row |
| `413 OBJECT_LIMIT` | 2000 pending+ready+deleting rows | delete or raise `max_objects_per_project` |
| `409 OBJECT_MISSING` | signed upload never happened / expired | re-init and upload again |
| `409 NOT_PENDING` | completing a failed/deleted row | inspect `storage_objects.status` |
| `503 DELETION_FAILED` | Storage delete failed or public copy remains | retry DELETE; check bucket policy |
| `429 RATE_LIMITED` | per-instance window | wait `retry-after`; it is not a shared limit |
| `415 UNSUPPORTED_FORMAT` | type outside the allowlist | convert to an allowed format |
| Storage insert denied during upload | pending metadata row missing/mismatched | verify the row's `object_path` equals the upload path and status is `pending` |

Useful read-only query:

```sql
select status, category, count(*), sum(size_bytes)
from public.storage_objects
where user_id = '<uuid>'
group by 1, 2 order by 1, 2;

select id, status, failure_reason, updated_at
from public.storage_objects
where status in ('pending', 'deleting', 'failed')
order by updated_at;
```

## 8. Rollback

This feature is additive and off by default.

1. **Fast rollback:** unset `MAVLY_FILE_STORAGE_ENABLED` and restart. All `/api/storage/*` routes return 503; existing features are untouched. New rows/objects remain quiescent.
2. **Data rollback (optional, destructive):** only after exporting `storage_objects` and confirming no consumer needs the files, drop `mavly-public` and `mavly-storage` objects and the new policies/tables/functions in reverse order. **Never** drop `project-attachments`, `project-images`, the Android artifact bucket, the backup bucket or any snapshot table.
3. There is no irreversible migration of existing data, so no data conversion rollback is required.

## 9. Operational dependencies

- Supabase Storage must be enabled for the project.
- Migration 95 must be applied before the flag is enabled.
- The app's Storage limits must permit 25 MB multipart/objects.
- No scanner, CDN, antivirus, background worker or third-party provider is involved.
