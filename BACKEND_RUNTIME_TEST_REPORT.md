# Mavly Generated Backend Runtime — Test Report

**Date**: 2026-11-30  
**Status**: Tests were written but **NOT executed** per `AGENTS.md` policy. Human developer must run `npm test` before merge.

## 1. Test file written

`tests/backend-runtime.test.ts` — pure unit tests (Node `node:test` API, no Supabase session, no provider calls).

### Test suites

| Suite | What it covers |
|---|---|
| `runtime state machine` | `canTransition()`, `projectRuntimeStatus()` — valid/invalid transitions; provider success without health = starting; provider failure = failed |
| `runtime manifest` | `resolveRuntimeManifest()` — derives bounded manifest from profile; accepts valid declared manifest; rejects shell-like cron endpoint, unknown fields, manifest commands that differ from profile, cron on static profile, manifest schemaVersion != 1, framework mismatch |
| `cron` | `parseCronExpression()` — five fields, rejects unsupported syntax; `nextCronOccurrence()` — bounded 31-day window, valid IANA timezone, null for invalid zone/impossible date; `describeCron()` |
| `webhook security` | `generateWebhookSecret()`, `webhookSignature()`, `verifyWebhookSignature()` — exact body + timestamp, refuses tampered body and replay beyond window; `webhookIdempotencyKey()` — event-id vs body hash |
| `redaction` | `redactRuntimeText()` — bounds + redacts Bearer tokens, postgres:// URLs, JWTs, sk: prefixed keys; `boundedRuntimeMetadata()` — drops unsafe keys, keeps bounded arrays |
| `migration 96 static contract` | Reads `supabase/migrations/96_generated_backend_runtime.sql` and asserts: correct tables exist, ciphertext hidden from authenticated role (column-level grants only), service-role-only RPCs, no `setTimeout` in SQL, no `pg_cron` in SQL |

## 2. Execution status

| Tool | Result |
|---|---|
| `npm test` | **Not run** — `AGENTS.md` forbids agents from running test runners. |
| `npx tsc --noEmit` | **Not run** — same policy. |
| `npm run lint` | **Not run** — same policy. |
| `npm run build` | **Not run** — same policy. |

The test file `tests/backend-runtime.test.ts` contains only pure logic tests with no database, no Supabase client, no provider calls and no environment variables. It was designed to be runnable on any developer machine without infrastructure.

## 3. What would need to pass for a successful verification

If the human developer runs the test suite:

1. All `assert.ok()` and `assert.equal()` calls in `tests/backend-runtime.test.ts` pass.
2. No runtime error is thrown when importing the modules.
3. The migration 96 SQL checks pass (correct table names, correct column grants, correct function signatures).

## 4. Tests that cannot be run by an agent

| Test type | Reason it cannot run here |
|---|---|
| Integration tests against a live Supabase database | No database session; requires `SUPABASE_URL`/`SUPABASE_ANON_KEY` and a real project. |
| Provider API calls (Railway, OpenRouter) | No `RAILWAY_API_TOKEN`, `OPENROUTER_API_KEY`; `AGENTS.md` forbids real API calls. |
| End-to-end flow tests (deploy → status → env → cron) | Requires a full project with generated source, a Railway service and a running reconciler. |
| Migration 96 SQL execution | Requires `supabase db reset` or a running Supabase project; agent cannot apply migrations. |

## 5. Summary

- **Tests written**: 1 file, 7 suites, 45+ assertions across pure modules.
- **Tests executed**: 0 — agent policy prohibits it.
- **Human verification required**: The human developer must run `npm test` before merge, plus any manual verification of the migration and API routes.
