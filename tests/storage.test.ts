/**
 * ═══ UNIFIED FILE STORAGE — PURE UNIT TESTS ═════════════════════════════════
 *
 * ⚠️ NOT EXECUTED BY THE AGENT. AGENTS.md forbids running test runners, so
 * these tests were written and statically reviewed but the human developer runs
 * them before merge:
 *
 *   npm test            # includes tests/storage.test.ts
 *
 * Everything below is pure: no Supabase client, no Storage provider, no file
 * writes, no network and no provider call. The integration behaviours that need
 * a database/Storage (RLS, quota transactions, signed URLs) are covered by the
 * manual checklist in FILE_STORAGE_TEST_REPORT.md, not here.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildPublicObjectPath,
  buildStorageObjectPath,
  parseStoragePath,
  pathBelongsToUser,
  sanitizeStorageFilename,
} from "../src/lib/storage/storage-paths";
import {
  detectStorageSignature,
  validateStorageUpload,
} from "../src/lib/storage/storage-validation";
import { assessQuota, usageViewFromRpc } from "../src/lib/storage/storage-quotas";
import {
  canDeleteObject,
  canDownloadObject,
  canPublishObject,
  canPublishCategory,
  canUnpublishObject,
  isPubliclyReadable,
} from "../src/lib/storage/storage-permissions";
import {
  parseStorageListQuery,
  storageObjectView,
} from "../src/lib/storage/storage-metadata";
import {
  PREVIEW_MAX_CSV_COLUMNS,
  buildTextPreview,
  parseCsvLine,
  previewCsv,
  previewKindFor,
} from "../src/lib/storage/storage-preview";
import { storageError, storageErrorFromMessage } from "../src/lib/storage/storage-errors";
import {
  consumeStorageRateLimit,
  resetStorageRateLimits,
} from "../src/lib/storage/storage-rate-limit";
import { DEFAULT_STORAGE_LIMITS, type StorageObjectRow } from "../src/lib/storage/storage-types";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_USER = "22222222-2222-4222-8222-222222222222";
const FILE_ID = "33333333-3333-4333-8333-333333333333";

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const PDF_BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
const MZ_BYTES = new Uint8Array([0x4d, 0x5a, 0x90, 0x00]);

// ── Filename sanitization ───────────────────────────────────────────────────

test("a traversal filename is reduced to its basename", () => {
  assert.equal(sanitizeStorageFilename("../../etc/passwd"), "passwd");
  assert.equal(sanitizeStorageFilename("..\\..\\windows\\system32\\cmd.txt"), "cmd.txt");
});

test("control characters, spaces and unicode are removed from a filename", () => {
  const name = sanitizeStorageFilename("My  R\u00e9sum\u00e9\u0000 (final).pdf");
  assert.match(name, /^[A-Za-z0-9][A-Za-z0-9._-]*$/);
  assert.ok(name.endsWith(".pdf"));
});

test("double dots never survive a filename", () => {
  const name = sanitizeStorageFilename("a..b.txt");
  assert.equal(name.includes(".."), false);
  assert.equal(name, "a.b.txt");
});

test("a filename with no usable stem falls back to `file`", () => {
  assert.equal(sanitizeStorageFilename("***.png"), "file.png");
  assert.equal(sanitizeStorageFilename(""), "file");
});

test("a long filename is bounded and keeps its extension", () => {
  const name = sanitizeStorageFilename(`${"a".repeat(500)}.jpeg`);
  assert.ok(name.length <= 180);
  assert.ok(name.endsWith(".jpeg"));
});

// ── Path generation ─────────────────────────────────────────────────────────

test("the object path is the five-segment server-derived shape", () => {
  const path = buildStorageObjectPath({
    userId: USER_ID,
    projectId: "my-project",
    category: "project-assets",
    fileId: FILE_ID,
    filename: "Report Final.pdf",
  });
  assert.equal(path, `${USER_ID}/my-project/project-assets/${FILE_ID}/Report-Final.pdf`);
  assert.ok(parseStoragePath(path));
  assert.equal(pathBelongsToUser(path, USER_ID), true);
  assert.equal(pathBelongsToUser(path, OTHER_USER), false);
});

test("a user-level file uses the literal `user` project segment", () => {
  const path = buildStorageObjectPath({
    userId: USER_ID,
    projectId: null,
    category: "user-uploads",
    fileId: FILE_ID,
    filename: "notes.txt",
  });
  assert.equal(path, `${USER_ID}/user/user-uploads/${FILE_ID}/notes.txt`);
});

test("an unsafe user id or project slug produces no path", () => {
  assert.equal(
    buildStorageObjectPath({
      userId: "../../etc",
      projectId: "my-project",
      category: "project-assets",
      fileId: FILE_ID,
      filename: "a.png",
    }),
    null,
  );
  assert.equal(
    buildStorageObjectPath({
      userId: USER_ID,
      projectId: "Bad Project",
      category: "project-assets",
      fileId: FILE_ID,
      filename: "a.png",
    }),
    null,
  );
});

test("the public path swaps the category segment and keeps the filename", () => {
  const publicPath = buildPublicObjectPath({
    userId: USER_ID,
    projectId: "my-project",
    fileId: FILE_ID,
    filename: "photo.png",
  });
  assert.equal(publicPath, `${USER_ID}/my-project/public-assets/${FILE_ID}/photo.png`);
});

test("the parser rejects traversal, extra segments and foreign shapes", () => {
  assert.equal(parseStoragePath(`${USER_ID}/proj/project-assets/${FILE_ID}/../x.png`), null);
  assert.equal(parseStoragePath(`${USER_ID}/proj/project-assets/${FILE_ID}/a/b.png`), null);
  assert.equal(parseStoragePath("/leading/slash/and/more/file.png"), null);
  assert.equal(parseStoragePath(null), null);
});

// ── Upload validation ───────────────────────────────────────────────────────

test("a real PNG passes and its canonical MIME is derived from the extension", () => {
  const result = validateStorageUpload({
    filename: "logo.png",
    declaredMime: "image/png",
    sizeBytes: PNG_BYTES.length,
    bytes: PNG_BYTES,
    maxFileBytes: 1024,
    category: "project-assets",
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.mimeType, "image/png");
    assert.equal(result.family, "image");
    assert.equal(result.requiresScan, false);
  }
});

test("a PNG named .jpg is refused on its signature", () => {
  const result = validateStorageUpload({
    filename: "fake.jpg",
    declaredMime: "image/jpeg",
    sizeBytes: PNG_BYTES.length,
    bytes: PNG_BYTES,
    maxFileBytes: 1024,
    category: "project-assets",
  });
  assert.equal(result.ok, false);
  if (result.ok === false) assert.equal(result.code, "SIGNATURE_MISMATCH");
});

test("an executable is refused even with an allowed extension", () => {
  const result = validateStorageUpload({
    filename: "installer.png",
    declaredMime: "image/png",
    sizeBytes: MZ_BYTES.length,
    bytes: MZ_BYTES,
    maxFileBytes: 1024,
    category: "project-assets",
  });
  assert.equal(result.ok, false);
  if (result.ok === false) assert.equal(result.code, "UNSAFE_FILE");
});

test("SVG, HTML and JavaScript are not supported", () => {
  for (const filename of ["icon.svg", "page.html", "app.js"]) {
    const result = validateStorageUpload({
      filename,
      declaredMime: "text/plain",
      sizeBytes: 10,
      maxFileBytes: 1024,
      category: "project-assets",
    });
    assert.equal(result.ok, false);
    if (result.ok === false) assert.equal(result.code, "UNSUPPORTED_FORMAT");
  }
});

test("a declared MIME that contradicts the extension is refused", () => {
  const result = validateStorageUpload({
    filename: "report.pdf",
    declaredMime: "video/mp4",
    sizeBytes: PDF_BYTES.length,
    bytes: PDF_BYTES,
    maxFileBytes: 1024,
    category: "project-assets",
  });
  assert.equal(result.ok, false);
  if (result.ok === false) assert.equal(result.code, "MIME_MISMATCH");
});

test("an empty or oversized file is refused", () => {
  const empty = validateStorageUpload({
    filename: "a.txt",
    declaredMime: "text/plain",
    sizeBytes: 0,
    maxFileBytes: 10,
    category: "project-assets",
  });
  assert.equal(empty.ok, false);

  const large = validateStorageUpload({
    filename: "a.pdf",
    declaredMime: "application/pdf",
    sizeBytes: 11,
    maxFileBytes: 10,
    category: "project-assets",
  });
  assert.equal(large.ok, false);
  if (large.ok === false) assert.equal(large.code, "FILE_TOO_LARGE");
});

test("generated-assets accepts images only", () => {
  const result = validateStorageUpload({
    filename: "invoice.pdf",
    declaredMime: "application/pdf",
    sizeBytes: PDF_BYTES.length,
    bytes: PDF_BYTES,
    maxFileBytes: 1024,
    category: "generated-assets",
  });
  assert.equal(result.ok, false);
  if (result.ok === false) assert.equal(result.code, "CATEGORY_MIME_NOT_ALLOWED");
});

test("signature detection recognises the allowlisted formats", () => {
  assert.equal(detectStorageSignature(PNG_BYTES), "png");
  assert.equal(detectStorageSignature(PDF_BYTES), "pdf");
  assert.equal(detectStorageSignature(MZ_BYTES), "executable");
  assert.equal(detectStorageSignature(new Uint8Array([1, 2, 3])), "none");
});

// ── Quotas ──────────────────────────────────────────────────────────────────

test("quota arithmetic refuses what does not fit and reports the remainder", () => {
  const ok = assessQuota({ sizeBytes: 100, usedBytes: 400, limitBytes: 1000 });
  assert.equal(ok.allowed, true);
  assert.equal(ok.remainingBytes, 600);

  const over = assessQuota({ sizeBytes: 700, usedBytes: 400, limitBytes: 1000 });
  assert.equal(over.allowed, false);
  assert.equal(over.reason, "quota_exceeded");

  const tooBig = assessQuota({
    sizeBytes: 200,
    usedBytes: 0,
    limitBytes: 1000,
    maxFileBytes: 100,
  });
  assert.equal(tooBig.allowed, false);
  assert.equal(tooBig.reason, "file_too_large");

  const invalid = assessQuota({ sizeBytes: 0, usedBytes: 0, limitBytes: 1000 });
  assert.equal(invalid.allowed, false);
  assert.equal(invalid.reason, "invalid_size");
});

test("the usage view maps snake_case RPC fields and falls back to display limits", () => {
  const view = usageViewFromRpc(
    {
      scope: "project",
      project_id: "my-project",
      accounted_bytes: 500,
      ready_bytes: 400,
      pending_bytes: 100,
      object_count: 3,
      pending_count: 1,
      failed_count: 2,
      deleted_count: 1,
      by_category: { "project-assets": 500 },
      max_file_bytes: 1000,
      user_quota_bytes: 5000,
      project_quota_bytes: 2000,
      max_objects_per_project: 50,
    },
    DEFAULT_STORAGE_LIMITS,
  );
  assert.equal(view.scope, "project");
  assert.equal(view.accountedBytes, 500);
  assert.equal(view.byCategory["project-assets"], 500);
  assert.equal(view.limits.projectQuotaBytes, 2000);

  const fallback = usageViewFromRpc(null, DEFAULT_STORAGE_LIMITS);
  assert.equal(fallback.accountedBytes, 0);
  assert.equal(fallback.limits.maxFileBytes, DEFAULT_STORAGE_LIMITS.maxFileBytes);
});

// ── Permissions ─────────────────────────────────────────────────────────────

const baseRow: StorageObjectRow = {
  id: FILE_ID,
  user_id: USER_ID,
  project_id: "my-project",
  bucket_id: "mavly-storage",
  object_path: `${USER_ID}/my-project/project-assets/${FILE_ID}/photo.png`,
  original_filename: "photo.png",
  mime_type: "image/png",
  size_bytes: 100,
  category: "project-assets",
  visibility: "private",
  status: "ready",
  scan_status: "not_required",
  checksum: null,
  public_path: null,
  public_url: null,
  metadata: {},
  failure_reason: null,
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
  completed_at: "2026-01-01T00:00:00.000Z",
  deleted_at: null,
};

test("only the owner may read or delete; a pending file is not downloadable", () => {
  assert.equal(canDownloadObject({ row: baseRow, userId: USER_ID }), true);
  assert.equal(canDownloadObject({ row: baseRow, userId: OTHER_USER }), false);
  assert.equal(
    canDownloadObject({ row: { ...baseRow, status: "pending" }, userId: USER_ID }),
    false,
  );
  assert.equal(canDeleteObject({ row: baseRow, userId: OTHER_USER }), false);
  assert.equal(canDeleteObject({ row: baseRow, userId: USER_ID }), true);
});

test("public files are readable by anyone only when published and ready", () => {
  const published = {
    ...baseRow,
    visibility: "public" as const,
    public_path: `${USER_ID}/my-project/public-assets/${FILE_ID}/photo.png`,
    public_url: "https://example.test/photo.png",
  };
  assert.equal(canDownloadObject({ row: published, userId: OTHER_USER }), true);
  assert.equal(
    isPubliclyReadable({
      visibility: "public",
      status: "ready",
      publicUrl: published.public_url,
    }),
    true,
  );
  assert.equal(
    isPubliclyReadable({ visibility: "public", status: "ready", publicUrl: null }),
    false,
  );
});

test("publishing is limited to asset categories and a ready private owner row", () => {
  assert.equal(canPublishCategory("project-assets"), true);
  assert.equal(canPublishCategory("chat-attachments"), false);
  assert.equal(canPublishCategory("user-uploads"), false);
  assert.equal(canPublishObject({ row: baseRow, userId: USER_ID }), true);
  assert.equal(canPublishObject({ row: baseRow, userId: OTHER_USER }), false);
  assert.equal(
    canPublishObject({ row: { ...baseRow, category: "user-uploads" }, userId: USER_ID }),
    false,
  );
  assert.equal(
    canUnpublishObject({
      row: {
        ...baseRow,
        visibility: "public",
        public_path: `${USER_ID}/my-project/public-assets/${FILE_ID}/photo.png`,
      },
      userId: USER_ID,
    }),
    true,
  );
});

// ── Metadata / pagination ───────────────────────────────────────────────────

test("pagination is bounded and rejects non-numeric values", () => {
  const ok = parseStorageListQuery(new URLSearchParams("limit=50&offset=10"));
  assert.equal(ok.ok, true);
  if (ok.ok) assert.deepEqual(ok.query, { limit: 50, offset: 10 });

  assert.equal(parseStorageListQuery(new URLSearchParams("limit=0")).ok, false);
  assert.equal(parseStorageListQuery(new URLSearchParams("limit=101")).ok, false);
  assert.equal(parseStorageListQuery(new URLSearchParams("limit=abc")).ok, false);
  assert.equal(parseStorageListQuery(new URLSearchParams("offset=-1")).ok, false);

  const fallback = parseStorageListQuery(new URLSearchParams(""));
  assert.equal(fallback.ok, true);
  if (fallback.ok) assert.deepEqual(fallback.query, { limit: 20, offset: 0 });
});

test("the object view hides the public URL unless the file is published", () => {
  const privateView = storageObjectView(baseRow);
  assert.equal(privateView.publicUrl, null);
  assert.equal(privateView.name, "photo.png");
  assert.equal("object_path" in privateView, false);

  const publicView = storageObjectView({
    ...baseRow,
    visibility: "public",
    public_path: "x",
    public_url: "https://example.test/photo.png",
  });
  assert.equal(publicView.publicUrl, "https://example.test/photo.png");
});

// ── Preview ─────────────────────────────────────────────────────────────────

test("preview kinds follow MIME and extension", () => {
  assert.equal(previewKindFor("image/png", "a.png"), "image");
  assert.equal(previewKindFor("application/pdf", "a.pdf"), "pdf");
  assert.equal(previewKindFor("application/json", "a.json"), "json");
  assert.equal(previewKindFor("text/csv", "a.csv"), "csv");
  assert.equal(previewKindFor("text/plain", "a.txt"), "text");
  assert.equal(previewKindFor("video/mp4", "a.mp4"), "download-only");
});

test("CSV parsing honours quoted fields and escaped quotes", () => {
  assert.deepEqual(parseCsvLine('"a,b",c'), ["a,b", "c"]);
  assert.deepEqual(parseCsvLine('"say ""hi""",ok'), ['say "hi"', "ok"]);
});

test("CSV preview is row- and column-bounded", () => {
  const manyRows = Array.from({ length: 500 }, (_, i) => `${i},x`).join("\n");
  const preview = previewCsv(manyRows);
  assert.equal(preview.rows.length, 200);
  assert.equal(preview.truncated, true);

  const wide = parseCsvLine(Array.from({ length: 60 }, () => "v").join(","));
  const bounded = previewCsv(wide.join(","));
  assert.equal(bounded.rows[0].length, PREVIEW_MAX_CSV_COLUMNS);
  assert.equal(bounded.truncated, true);
});

test("JSON preview returns parsed data and rejects invalid JSON", () => {
  const bytes = new TextEncoder().encode('{"ok":true}');
  const good = buildTextPreview("json", bytes);
  assert.ok(!("error" in good));
  if (!("error" in good)) assert.deepEqual(good.json, { ok: true });

  const bad = buildTextPreview("json", new TextEncoder().encode("{nope"));
  assert.ok("error" in bad);
});

// ── Errors ──────────────────────────────────────────────────────────────────

test("database error tokens map to stable HTTP errors", () => {
  assert.equal(storageErrorFromMessage("STORAGE_QUOTA_EXCEEDED").code, "QUOTA_EXCEEDED");
  assert.equal(
    storageErrorFromMessage("POSTGRES: STORAGE_PROJECT_QUOTA_EXCEEDED").code,
    "PROJECT_QUOTA_EXCEEDED",
  );
  assert.equal(storageErrorFromMessage("PROJECT_FORBIDDEN").status, 403);
  assert.equal(
    storageErrorFromMessage("Could not find the function public.storage_usage(...)").code,
    "MIGRATION_REQUIRED",
  );
  const unknown = storageErrorFromMessage("connection reset");
  assert.equal(unknown.code, "STORAGE_FAILED");
  assert.equal(unknown.retryable, true);
  assert.equal(storageError("NOT_FOUND").status, 404);
});

// ── Rate limit ──────────────────────────────────────────────────────────────

test("the per-instance window refuses past the configured limit", () => {
  resetStorageRateLimits();
  const now = 1_000_000;
  const config = { limit: 2, windowMs: 60_000 };
  assert.equal(consumeStorageRateLimit({ userId: "u1", action: "init", now, config }).allowed, true);
  assert.equal(consumeStorageRateLimit({ userId: "u1", action: "init", now: now + 1, config }).allowed, true);
  const third = consumeStorageRateLimit({ userId: "u1", action: "init", now: now + 2, config });
  assert.equal(third.allowed, false);
  assert.ok(third.retryAfterSeconds >= 1);

  const afterWindow = consumeStorageRateLimit({
    userId: "u1",
    action: "init",
    now: now + 60_001,
    config,
  });
  assert.equal(afterWindow.allowed, true);
});
