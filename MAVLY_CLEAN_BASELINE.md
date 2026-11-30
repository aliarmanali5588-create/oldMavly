# Mavly — Clean Backend Baseline

**Status:** AI builder, no customer-owned Supabase integration, customer Vercel/shared
publishing retired, a platform-wide production durable generation worker, and an off-by-default
isolated verification sandbox implemented; the
rest of the platform backend remains unavailable.
**Scope:** the Totalum VCaaS integration stays removed. Supabase authentication, OAuth,
sessions, project ownership and RLS are preserved. OpenRouter is the active server-only
website/code-generation provider, and its server-only key serves the image path. Production
source generation executes on Railway; Vercel remains Mavly's platform and may host the
standalone image/inline preview paths and isolated Vercel Sandbox consumers. Text generation
is fixed to `deepseek/deepseek-v4.1-flash`. Production admission and worker claims fail closed
until migration 86 is applied and the Railway worker records fresh account-model-list
evidence; no deployed Railway evidence has been observed here. Migration 69 remains historical;
86 replaces its dated constraint and adds per-request OpenRouter usage accounting. There are no text-model
tiers, role-specific models, or fallback models. Customer Vercel publishing and shared
tenant hosting are retired; existing deployments and records are preserved for manual review.

No Totalum endpoint is called. No deployment, GitHub push, production SQL, secret
revocation or database mutation was performed while preparing this document.

---

## 1. Current state

| Area | State |
| --- | --- |
| Marketing homepage (`/`) | Loads. |
| Sign-in page (`/login`) | Loads. Google and GitHub OAuth start are unchanged. |
| Supabase authentication | `@supabase/ssr` clients, session refresh in `src/proxy.ts`, `/auth/callback`, `/auth/signout`. |
| Account suspension | Auth `banned_until` remains authoritative (migration 45). The proxy checks each verified request; migration 49 adds an authenticated caller-only reason RPC and a service-role-only worker status check while the audit table remains admin-readable only. `/api/account/restriction` supports a workspace-wide watcher that redirects already-open sessions and detects unblocking. Generation workers stop suspended users' active runs at the next safe checkpoint and release reserved credits. Apply migration 49 after migration 48. |
| Admin authentication | Migration 55 adds the UUID-bound `admin_users` registry and fixed eight-hour `admin_sessions` grants for the approved `aliarmanali5588@gmail.com` identity. `/adminsh` pages, `/api/adminsh/*` routes and admin RPCs use the server-side status check; the PWA keeps the existing persistent SSR cookie session and routes an active admin directly from `/dashboard` to the console. The migration registers only an existing confirmed Auth user and has not been applied or verified against a live Supabase project here. See `docs/runbooks/admin-authentication.md`. |
| Session-gated pages | `/dashboard` and `/project/*` redirect signed-out visitors to `/login`. |
| API session gate | `/api/*` returns JSON `401 UNAUTHENTICATED` without a verified session. |
| Project ownership | `public.projects`, RLS, `registerProjectOwnership`, `checkProjectAccess`, `enforceProjectScope`. |
| Project CRUD | Create/list/launch/get/update/delete, stored in Supabase. |
| Project type and Android workspace | `public.projects.project_type` (migration 22) distinguishes `website` and `android`. Android projects are created idempotently (migration 25), appear as Android in dashboard cards, and open a Kotlin/Compose source workspace using the same authorized `/project/{id}` route. Android prompts use the same durable generation pipeline with a native profile; the resulting complete source is re-validated by `src/lib/android/contract.ts`. Optional, cohort-gated isolated debug builds are implemented in migration 26 and the generation worker: a pinned toolchain image builds an immutable snapshot offline, validates the APK and stores it privately for an owner-authorized short-lived download. The reproducible image definition lives in `infra/android-build/` (digest-pinned base, checksum-verified JDK 17/Gradle 8.9/SDK 35, seed-warmed offline Gradle cache); the repository does not build or publish it. Release signing, AABs, store publishing and emulator/device preview remain unavailable and are reported as such. |
| AI generation | The active `src/lib/mavly/run-agent.ts` → `src/lib/ai/agent.ts` → `src/lib/ai/provider.ts` → `src/lib/ai/openrouter.ts` pipeline serves both websites (Next.js profile) and Android apps (Kotlin/Compose profile). Production admissions use the durable worker; local development and Vercel previews retain the inline `after()` path. Worker execution rechecks the persisted project type before generation and does not enqueue the Next.js verification sandbox for an Android run. |
| Chat attachments | `POST /api/vcaas/upload/{projectId}` validates file name/MIME/bytes, stores private bytes in the `project-attachments` bucket and writes metadata only through migration 74's owner-checked RPC. The browser sends only attachment ids; `resolveAttachmentIds` re-reads them through RLS and `loadRunAttachmentContext` reads the immutable run binding written by `bind_project_run_attachments`. Extracted text and vision images, not raw URLs or client claims, are bounded generation context. Migrations 73 and 74 are required; no live Storage/RLS behavior has been verified here. |
| Durable generation worker (Railway execution) | Production admissions use the existing `project_runs` queue. `workers/supervisor.mjs` binds the app to `127.0.0.1` and calls the authenticated tick; worker admission requires the runtime marker plus all four Railway runtime IDs. The worker uses Supabase service-role, Supabase URL, OpenRouter and `CRON_SECRET`; the separate `MAVLY_GENERATION_WORKER_CLAIM_SECRET` is Railway-only and its SHA-256 hash is held in the private database schema. Migration 71 (after 70) revokes direct `claim_generation_job` access, gates the claim RPC on that proof and the fixed `railway-generation-worker` id, fences active leases in SQL, and requires schema marker 75 after forward-only migration 75 makes the stored-hash comparison fixed-length. It removes the known legacy AWS publisher/dispatch procedures and exact generation-dispatch trigger while preserving run/checkpoint and AWS publication history. Every active worker lease returns to `retry_wait` with its existing run ID/checkpoints because a stored worker ID cannot prove its host. The migration does not remove customer AWS sites, S3 objects or CloudFront routes; operators must verify those externally. Local development and Vercel previews remain inline. The Railway container, migration, claim proof and live queue have not been verified; see `docs/runbooks/generation-worker.md` and `docs/migration/GENERATION_WORKER_MIGRATION.md`. |
| Verification sandbox (opt-in) | Off unless `MAVLY_VERIFICATION_SANDBOX_ENABLED`, an explicit `MAVLY_VERIFICATION_SANDBOX_PROJECTS` cohort, a Vercel provider credential, `SUPABASE_SERVICE_ROLE_KEY` and the Supabase URL are all configured, and migrations 17 then 19 are applied. Only worker-dispatched runs enqueue one verification per completed run and ready snapshot. Later worker ticks re-validate the snapshot, build it in an isolated Vercel Sandbox microVM, start the validated production server on loopback and run a sandbox-local health check. `passed` requires the build, the runtime start and a `2xx`/`3xx` health response; build-only success is never `passed`. Stages run detached and are polled across ticks; every terminal path destroys the sandbox. Unsupported formats return `unsupported_runtime`. A separately opt-in bounded AI repair (default 1, hard cap 2) may create a new immutable snapshot for a source-level failure and rerun the checks. Preview stays unavailable because there is no authenticated proxy. Status appears only in the existing authorized `agent/status` / `agent/stop` responses. See `docs/architecture/phase-4-runtime-verification.md`. |
| Live runtime preview (opt-in) | Off unless `MAVLY_RUNTIME_SANDBOX_ENABLED`, server-only `E2B_API_KEY`, an explicit `MAVLY_RUNTIME_SANDBOX_TEMPLATE`, the Supabase URL and migrations 34/57/58 are configured. There is no per-project allowlist: `MAVLY_RUNTIME_SANDBOX_PROJECTS` is an optional temporary restriction and empty/`*` means every eligible project. For supported React + Vite, Next.js or Expo Web projects, Mavly copies authoritative `project_files` into an isolated E2B sandbox, installs with scripts disabled, starts a fixed framework command and marks the session `ready` only after a server-side request to the validated preview host returns 2xx/3xx. One durable row per project enforces a single active sandbox; ready sessions are reused with a renewed lifetime, and changed source is copied into the running sandbox. The backend orchestrates everything through `POST /api/runtime/{id} { action: "ensure" }` (the workspace has no Start/Restart/Stop/Sync controls): it reuses, syncs or provisions, and a provider-expired sandbox is re-provisioned from `project_files`. Automatic recovery is bounded by `src/lib/runtime-sandbox/recovery.ts` (3 attempts per source hash, identical-failure stop, backoff, persisted in `diagnostics.recovery`). Migration 58's cascade-safe outbox retries failed termination independently of the runtime row. Owner Stop is successful only after provider termination confirmation, and application project deletion waits for that confirmation. The sandbox never writes back to `project_files`. The admin-only `POST /api/adminsh/e2b/connection-check` performs a transient create/echo/verify/terminate check without requiring the preview flag; the owner reports a successful production check for template `ova8i9wkir9pgsoccbl3`, but the live project runtime has not been verified. See `docs/architecture/phase-13-live-runtime-preview.md`. |
| Generation preview | New-project plans always include `preview.html`; it is generated in its own batch. Batch parsing accepts only requested paths and refuses an incomplete HTML document. Progress stages use durable run state, manifest/checkpoints, and the static-preview resolver; the UI uses an indeterminate bar rather than estimated completion percentages. The workspace labels the preview `ready`/`stale`/`incomplete`/`unavailable` from the saved entry plus the latest durable run, and offers `agent/resume` when a failed run can be recovered. |
| Project starter | Every website project persists the server-authored Next.js App Router + TypeScript + Tailwind CSS v4 starter (`package.json`, `tsconfig.json`, `next.config.ts`, `postcss.config.mjs`, `app/layout.tsx`, `app/page.tsx`, `app/globals.css`, `README.md`, `.mavly/.starter.json`) in `project_files` at creation, so the explorer, snapshots, ZIP, GitHub, preview and runtime see a real project before the first generation. The starter is seeded only into a website project with no application files and never overwrites a persisted file; an existing generated or imported project is untouched. A starter-seeded project keeps `mode = create` until the server-written work log records a completed run, and `package.json` is merged (dependency additions only) while `tsconfig.json`, `next.config.ts` and `postcss.config.mjs` keep their persisted content. A website project whose run selects the Expo (React Native Web) profile instead receives the Expo Router starter (`package.json`, `app.json`, `babel.config.js`, `app/_layout.tsx`, `app/index.tsx`, `README.md`, `.mavly/.starter.json`) after the pristine Next.js files are removed; its `package.json`, `app.json` and `babel.config.js` are managed the same way, and native Android keeps its Kotlin/Compose profile. Neither starter contains `preview.html`, a lockfile or an installed dependency set; `infra/e2b/` warms the npm tarball cache at template build time. No live creation, generation or runtime run has been exercised. |
| Internal website generation policy + persisted work log | `.mavly/.agentrules.md` is no longer created, seeded, read or persisted. The authoritative policy is server-authored in `src/lib/project-rules/internal-policy.ts` and injected directly into website planning/batch/repair prompts as authoritative Mavly system instructions, never as a project file; progressive task-aware selection still keeps core invariants in every prompt. `.mavly/.agentwork.md` remains the initially empty, bounded durable work log in the RLS-scoped `project_files` table; manifest requests receive the bounded full handoff and batch requests a compact newest-entry handoff. The exact legacy path is removed from starters, the server seed inventory, editor writes, the source explorer, ZIP exports, GitHub imports/snapshots and snapshot restores; an exact-path lazy cleanup runs through the caller/worker client, and forward-only migration 88 deletes only that exact row from existing projects (`.agentwork.md`, `.starter.json`, ownership and unrelated files are preserved). No new service-role path or browser deletion privilege is added. Control paths under `.mavly/**` remain protected and excluded from agent writes, ordinary retrieval/batch source context, preview/published/runtime source and source-editor/manifest/restore/GitHub overwrite paths. Provider attempts still record instruction-context observability (profile/hash/chars/context chars/file count) alongside existing token/cost fields. Website completion still requires structural static checks, the global selection rule and a verified work-state write before fenced terminal success. These checks do **not** claim a build, render or runtime verification. Live provider/model behavior, migration 88 and live cleanup have not been exercised. |
| Text generation | `src/lib/ai/provider.ts` serves every website/Android generation request through OpenRouter (`src/lib/ai/openrouter.ts`) using only `deepseek/deepseek-v4.1-flash`. Requests send `provider: { sort: "price" }` (a routing preference, not a model override), `usage: { include: true }` and `stream_options: { include_usage: true }`; every real attempt records response/generation/request ids, reported upstream provider, stage/batch/retry context, timing, tokens and provider-reported cost through migration 86's service-role-only RPC. Unknown cost stays NULL. The catalog marks account access unverified, so the API and worker fail closed and the adapter refuses network dispatch. There are no model tiers, specialist models or fallback. The shared chat contract lives in `src/lib/ai/chat-contract.ts`. Once separately verified and enabled, requests remain **streamed**: each call class has one absolute cap plus a shorter idle-progress window (`src/lib/ai/budget.ts`), and accumulation/completion rules live in `src/lib/ai/stream-contract.ts`. A cancelled, unknown-reason or prematurely closed stream is a failure even when text arrived; timeouts reduce batch scope instead of repeating an identical request; each run has a bounded provider-attempt ceiling. |
| Conversation and runs | Persisted in `project_messages` and `project_runs`, polled by the workspace. |
| Project settings | Owner-editable name/description through `PATCH /projects/{id}`; the derived Mavly address is read-only. |
| Project secrets | Write-only AES-256-GCM ciphertext per project/environment; API responses carry metadata only. Values are not injected into the static output. |
| Managed Neon databases + app data API (opt-in) | Only worker-dispatched projects in an explicit cohort can provision one quota-bounded Neon project per Mavly project. A validated `dataModel` is compiled into additive, idempotent steps and applied by a ledgered, advisory-locked runner that reads the schema back before anything is called ready. `ready` separately requires a verified connection, a verified schema and a configured data gateway; `provisioned` alone is only "a database exists". Generated apps call `/api/app/v1/apps/{projectId}/data|auth/*`, which executes only Mavly-authored parameterized SQL and scopes user rows by the end user's own session; no connection credential ever reaches the model, browser or project files. End-user accounts (scrypt + hashed opaque sessions) live in the customer database. Requires approved Neon Agent Plan access, migrations 30 and 35, and explicit server configuration. **Not implemented:** a hosting runtime for generated server code, password reset, automatic database deletion/cleanup, backup/restore and Mavly credit pricing for databases. No live provisioning, schema run or gateway request has been verified. |
| Project activity | Real run history aggregated from `project_runs`; visitor analytics are not collected. |
| Project files | `project_files`; tree/content reads and content writes. |
| Image generation | The locked model is `black-forest-labs/flux-3-image-klein` (FLUX 3 Image Klein) on OpenRouter's dedicated image API. Planning-driven website imagery (off by default, migrations 33 + 92) is gated by a durable Planner authorization consumed once per run; it persists approved assets and gives the coding agent their URLs. The standalone `POST …/images/generate` route uses the same model, returns base64, persists nothing and has no UI caller. Provider spend is recorded in USD and (with an operator FX rate) INR as evidence; nothing is charged to user credits. |
| Source archive | ZIP built from `project_files`. |
| Restore points | `project_snapshots` + `project_snapshot_files`; a "Restore Code" action in the chat. |
| GitHub | A GitHub App with user-to-server tokens: connect, push, import. |
| Preview | Generated static `preview.html`, or an imported static `index.html` / `public/index.html` with local assets, served with a CSP sandbox. Framework entry points that need a build are reported as unsupported. For an enabled supported website project, the workspace automatically prepares and shows the validated live E2B preview; the static panel stays mounted as the fallback and until readiness is verified. |
| Supabase account connection | OAuth + PKCE, encrypted access/refresh tokens, organization/project discovery, one selected project. |
| Customer publishing | Railway customer publishing is implemented but opt-in: `MAVLY_RAILWAY_HOSTING_ENABLED`, valid Railway credentials and GitHub App, Cloudflare DNS and migrations 72/76. `MAVLY_RAILWAY_PROJECTS` is only an optional canary; empty/unset allows every eligible owned project. Legacy customer Vercel and shared publishing remain retired and fail closed. No Railway publish has been live-verified from this repository. |
| Shared tenant hosting | Retired. Historical published versions and routing records are preserved; the application refuses new publish/serve behavior and no cohort enables it. |
| `/api/config` | Still returns `{ ok: true, data: { configured: false } }`. |
| Visual shell | Dashboard, workspace, chat, composer, dialogs and preview frame render. |

Generated code is **never executed** on the Mavly server. Execution happens only inside an
isolated provider microVM: the opt-in verification build, loopback runtime start and
sandbox-local health check (which exposes no public port or preview URL), and the opt-in
Phase 13 **live preview** (an E2B sandbox running `npm install --ignore-scripts` and the
fixed Vite dev server, with a provider-hosted preview URL). Neither runs on a Mavly host,
and neither makes generated code authoritative. The generated backend otherwise exists
only as source files; the default preview is the standalone `preview.html` the model also
returns.

Customer Vercel publishing and shared tenant hosting are retired at the API boundary.
Historical Vercel deployment records and any provider-side sites are preserved; the
application reports their state as unknown and does not attempt provider polling or
takedown. Operators must review and manage any existing customer sites directly. This
does not retire Mavly's Vercel platform or separate Vercel Sandbox consumers used by
verification and Android builds.

---

## 2. Implemented locally

### Data

`supabase/migrations/03_ai_builder.sql` adds:

- `projects.label`, `projects.description`, `projects.updated_at` and
  `projects_update_own`;
- `project_files` (`project_id`, `path`, `content`, `updated_at`);
- `project_messages` (author, text, message type, created time);
- `project_runs` (status, model, prompt, timestamps, error);
- RLS policies for every child table, each requiring an owned parent row;
- one in-flight run per project (`project_runs_one_init_per_project`).

`supabase/migrations/10_generation_jobs.sql` adds:

- the durable `stage`, heartbeat, idempotency, provider-usage and checkpoint columns on
  `project_runs`;
- `project_run_batches`, one validated batch per row with per-path SHA-256 hashes and RLS
  inherited from the owning project;
- one unfinished run per project (`project_runs_one_active_per_project`) and a
  project-scoped idempotency index;
- `create_generation_job`, the SECURITY DEFINER admission gate (ownership, stale recovery,
  idempotency, one active run per project, serialized by a Postgres advisory lock). Since
  migration `63`, admission bounds the **accepted backlog** (10 per user, 2,000 globally)
  and execution capacity (2 per user, 8 globally) is enforced at claim time, so a queued
  request is stored instead of rejected.

Apply migration `10` before deploying code that reads these columns. By default the inline
`after()` path starts the run opportunistically; the user-authenticated `agent/resume`
endpoint reopens a failed/interrupted run from its verified checkpoints.

`supabase/migrations/16_durable_generation_worker.sql` adds the opt-in durable worker:

- queue/lease/retry columns on `project_runs` (`lease_token`, `lease_expires_at`,
  `job_attempt`, `max_job_attempts`, `next_attempt_at`, `enqueued_at`, `dispatched_at`,
  `dead_lettered_at`, `worker_id`, `trace_id`, `dispatch_mode`, sanitized error class and
  summary, reported cost);
- a `retry_wait` stage that is ready but not executing;
- indexes for the ready queue, expired leases, dead letters, trace lookup and worker
  heartbeat;
- `claim_generation_job` (`FOR UPDATE SKIP LOCKED`, service-role only), lease renewal,
  bounded retry scheduling, expired-lease recovery and an owner-only resume RPC;
- a column-level UPDATE grant for `authenticated` that excludes every worker-owned field,
  plus a `generation_worker_schema_version()` preflight (returns 16).

The admission RPC gains a `p_dispatch_mode` argument, so a run is either inline or worker
before it exists and the two mechanisms never compete. Apply migration `16` after `10`
and before enabling the worker; retired shared hosting is not a worker prerequisite.

`supabase/migrations/63_generation_queue_capacity.sql` separates the two limits migration
`16` conflated. Admission now counts every unfinished row against a 10-per-user /
2,000-global **backlog** ceiling, while `claim_generation_job` enforces the unchanged
2-per-user / 8-global **execution** caps under its own advisory lock. Every unfinished
`queued` or `retry_wait` row is durable accepted work, so the queue can hold a backlog that
far exceeds the worker's concurrency. The function signatures, return shapes and grants are
unchanged, and `generation_queue_schema_version()` (returns 63) is a capability marker the
worker does not require — a database without `63` keeps the old, smaller admission window
instead of failing closed. Apply it after `62` (and `16`/`32`) before relying on backlog
admission. It does not create 1,000 concurrent provider calls; the 8-global execution cap and
the provider's quota remain binding.

`supabase/migrations/17_verification_sandbox.sql` adds the opt-in verification sandbox:

- `project_verifications`, one row per generation run, linked to the owned project, run and
  ready snapshot with its `source_hash`; statuses cover in-flight stages plus `passed`,
  `failed`, `timed_out`, `cancelled`, `unsupported_runtime`, `configuration_error` and
  `infrastructure_error`;
- a fencing lease (`lease_token`, `lease_expires_at`, `worker_id`), attempt and hard
  deadline, bounded/sanitized diagnostics, exit code and durable cleanup state;
- `enqueue_verification` (service-role, idempotent on `run_id`, re-checks the completed run
  and snapshot hash, bounded by 1 active per project / 2 per user / 8 global),
  `claim_verification` (`FOR UPDATE SKIP LOCKED`, never starts a second sandbox),
  fenced stage/renew/release RPCs, idempotent `complete_verification`,
  `recover_expired_verification_leases`, bounded `claim_verification_cleanup` /
  `mark_verification_cleanup`, and owner-only `cancel_verification`;
- RLS: users may SELECT only their own rows through `projects` and may not INSERT/UPDATE/
  DELETE; worker RPCs are executable only by `service_role`; lease tokens, worker ids and
  raw provider sandbox ids are outside the authenticated column grant;
- a `verification_schema_version()` preflight (migration 17 returns 17; migration 19
  raises it to 19, which the current worker requires).

Apply migration `17` after `16` and before enabling verification. It is additive and does
not modify `project_runs`, `project_files`, snapshots or hosting tables. A disabled or
misconfigured deployment never enqueues work, and a missing marker fails closed.

`supabase/migrations/19_runtime_verification.sql` adds the Phase 4 runtime, health,
preview and repair state:

- effective snapshot/hash, `build_passed`, `runtime_started`, `health_passed`, runtime
  profile/port/exit/health-status and their timestamps, and a preview status/reason
  constrained to `unavailable`/`disabled`;
- `repair_status`, bounded `repair_attempts`/`repair_max_attempts` and
  `repaired_snapshot_id`, plus `project_verification_repairs` (one row per attempt, unique
  on verification+attempt, service-role-only writes);
- a terminal write that rejects `passed` without the build, runtime and health booleans
  (`PASSED_REQUIRES_RUNTIME`), a 7-argument enqueue, repair begin/finish RPCs and updated
  recovery/cancellation;
- `project_snapshots.kind` accepts `repair`; users still see only documented public result
  fields and never the sandbox/lease/worker columns;
- `verification_schema_version()` returns 19.

Apply `19` after `17` (and after `18` in file order) and before enabling runtime
verification. It is additive and non-destructive.

`supabase/migrations/34_runtime_sandboxes.sql` adds the opt-in Phase 13 live preview:

- `project_runtime_sandboxes`, one durable lifecycle row per live preview sandbox, with
  owner/project/run references, a server-only provider sandbox id, state, source hash,
  synced path manifest, validated port and preview URL, bounded logs/diagnostics, timing
  and expiry;
- a partial unique index and advisory lock that allow exactly one active sandbox per
  project, plus a database transition table (`ready` only from `starting`) and a `ready`
  constraint requiring the provider id, port and preview URL;
- owner-checked `SECURITY DEFINER` `begin_runtime_sandbox`,
  `update_runtime_sandbox` and `stop_runtime_sandbox`, a `service_role`-only bounded
  `expire_runtime_sandboxes` sweep, SELECT-only owner RLS and schema marker 34.

Apply `34` after `33` and before setting `MAVLY_RUNTIME_SANDBOX_ENABLED`. It is additive
and non-destructive; it does not alter generation runs, credits, images, verification,
payments or deployment. With the flag off no sandbox is created and the static preview is
unchanged. A real E2B sandbox, install and Vite server have **not** been exercised.

The app still uses the caller's own RLS-scoped Supabase client everywhere except the
durable worker. `SUPABASE_SERVICE_ROLE_KEY` is server-only and is confined to
`src/lib/supabase/worker.ts`, the worker orchestrator and the Render worker entrypoint
and the verification tick it invokes; the worker re-verifies the project owner itself.
RLS is unchanged. Sandbox provider
credentials are used only by the server-side adapter and are never uploaded into a sandbox.

`supabase/migrations/04_supabase_integration.sql` is retained as historical customer-
integration schema. Its runtime integration routes and modules have been retired. Do not
add a destructive migration or drop these tables automatically.

### API paths

The project routes run authentication → path scope → ownership → handler:

| Path | Behaviour |
| --- | --- |
| `GET /api/vcaas/projects` | Lists only the caller's projects. |
| `POST /api/vcaas/projects` | Creates a project row; a taken id gets a random suffix. |
| `POST /api/vcaas/projects/launch` | Creates the project, admits one durable run, inserts the first message and schedules generation. |
| `GET/PATCH/DELETE /api/vcaas/projects/{id}` | Read, update metadata, delete. |
| `POST /api/vcaas/projects/{id}/agent/start` | Atomically admits a run and schedules generation after the response. |
| `POST /api/vcaas/projects/{id}/agent/resume` | Reopens the latest failed/interrupted run from its manifest and verified checkpoints. |
| `POST /api/vcaas/projects/{id}/agent/stop` | Cooperatively cancels the active run; completed batches stay. |
| `GET /api/vcaas/projects/{id}/agent/status` | Latest run state plus messages since that run started. |
| `GET /api/vcaas/projects/{id}/agent/full-conversation` | Windowed message history. |
| `GET /api/vcaas/projects/{id}/files/tree` | Flat folders + files, filtered/paged. |
| `GET/PUT /api/vcaas/projects/{id}/files/content` | Read a file; save UTF-8 or base64 content. |
| `POST /api/vcaas/projects/{id}/images/generate` | One image from the server-side image model; returned as base64, not stored. |
| `GET /api/vcaas/source-code/{id}` | ZIP of the generated files. |
| `GET/HEAD /api/preview/{id}/…` | Sandboxed static preview: `preview.html`, `index.html`, or `public/index.html` plus local assets. |
| `GET /api/runtime/{id}` | Authenticated live-preview status and bounded diagnostics; never creates a sandbox. |
| `POST /api/runtime/{id}` | Fixed `start` / `restart` / `stop` / `build` actions for an owned, cohort-enabled project. |

The customer-owned Supabase connection is implemented as **Management API OAuth** (migration
40, `src/lib/integrations/supabase/`). There is no manual credential form: the owner
authorizes Mavly in Supabase's own consent screen, and the token pair is stored encrypted
server-side, bound to `(user, project, purpose)`. Routes:
`POST /api/projects/{id}/supabase/start` (authorization URL, server-generated state + PKCE),
`GET /auth/supabase/callback` (single-use state, code exchange, project list),
`GET|POST /api/projects/{id}/supabase` (status, select, refresh, disconnect) and
`GET|POST /api/projects/{id}/supabase/actions` (the allowlisted broker). The agent never
receives a token; it reads a bounded schema snapshot and mutating SQL still requires
explicit approval. Mavly's own Supabase infrastructure remains required for authentication,
RLS, project storage, runs, snapshots, and worker state.

### Image generation

The image catalog lives in `src/lib/ai/image-models.ts` — deliberately separate from
`models.ts`, so the website-generation model cannot resolve to an image model — and has
**one entry**: `black-forest-labs/flux-3-image-klein`, called on OpenRouter's **dedicated image
API** (`POST https://openrouter.ai/api/v1/images`), which is a different contract from
chat completions. Its parameters come from the provider's own endpoint record
(`GET /api/v1/images/models/black-forest-labs/flux-3-image-klein/endpoints`, checked 2026-11-29):
`aspect_ratio` is the 16-value enum (21:9, 2:1, 16:9, 3:2, 7:5, 4:3, 5:4, 1:1, 4:5, 3:4,
5:7, 2:3, 9:16, 1:2, 9:21, auto); `resolution` is 768/1K/1.5K/2K/4K; `output_format` is
jpeg/png; `n` is 1..1 (Mavly always sends 1); `input_references` accepts 0..10 but Mavly
has no reference-upload path, so none is ever sent. `response_format` is pinned to
`b64_json` explicitly. The provider lists a price floor of $0.008 per image; that floor is
used only for the run's pre-flight spend estimate, never as a charge. `seed`, `quality`,
`background` and `stream` are not in the record and are refused rather than silently
ignored. Reference images would need an upload path (not implemented) or a server-side URL
fetcher (an SSRF surface).

`MAVLY_IMAGE_MODEL` is a **selector over that one-entry catalog, not an injection point**:
a slug with no entry (a typo, a chat-completions model, another provider's model)
resolves to the locked model and never reaches OpenRouter. There is no second image model
and no fallback. Catalog validation is what makes the enforced options trustworthy —
aspect ratios and format support all come from the entry. Text generation is fixed to `deepseek/deepseek-v4.1-flash` and is never read by the image
path; the two catalogs share no entry.

The response is validated, not trusted: the base64 has to decode, be non-empty, be within
**3,000,000 bytes**, and start with a PNG or JPEG signature. The size cap is set by the
delivery path, not by memory: Mavly's own app builds for Vercel, whose Function response
body is limited to 4.5 MB, and base64 expands by 4/3. A larger provider image is reported
as `IMAGE_TOO_LARGE` instead of becoming a paid generation that fails at the platform
layer. A URL-only response is refused instead of fetched. At most one retry is made, and
only after a 429/502/503 — the provider's documented "nothing was generated" answers. A
timeout is never retried, because the first generation may already have completed and been
billed upstream.

Admission is a best-effort, per-instance request window: **5 per user per 10 minutes** and
**40 per instance per 10 minutes**, consumed after validation and before the provider call
(`src/lib/mavly/image-limits.ts`). It lives in module memory, so it does not coordinate
across serverless instances; a hard cap needs a persisted admission RPC and a migration,
which is not implemented. Over-limit requests answer `429 RATE_LIMITED` with `retry-after`.

On this standalone route the image is returned as base64 and is **not stored**, and no UI
calls it. Images are **not charged**: the credit foundation below covers generation runs
only, it is off by default, and no image price was invented. The provider's own cost stays
inside its server-side metadata and is deliberately **not** returned to the browser.

#### Planning-driven website imagery (off by default, migration 33)

The generation path, not that route, is where images now come from. When
`MAVLY_IMAGE_PLANNING_ENABLED` is truthy the planner returns `siteType` plus a bounded
`images` array inside its existing plan JSON. `src/lib/images/manifest.ts` validates every
entry (lowercase ids, unique ids, unique placements, site-relative paths, aspect ratios
from the model's own enum, bounded prompts/alt text) and rejects the whole plan on any
defect. `approveImagePlan` then decides **from backend policy only** how many assets are
paid for: required assets first, then priority, then id; anything over the count or USD
ceiling is recorded as **deferred** rather than dropped. The planner cannot raise either
limit — `MAVLY_IMAGE_MAX_ASSETS` (default 40, clamped 1..40),
`MAVLY_IMAGE_MAX_RUN_COST_USD` (default 0.30, clamped 0..1) and an explicit
`MAVLY_IMAGE_LARGE_CATALOG_PROJECTS` cohort (80 assets, and only when the plan names a
`catalog`) are the only sources of authority.

**Planner authorization (migration 92, required).** The planner returns an explicit
decision — `imagesRequired`, `websiteCategory`, `visualStyle`, `brandGuidelines`,
`reasoningSummary` and, only when images are required, the asset list. The server validates
it as a whole (a decline with assets, or an approval with none, is refused), derives a
`plannerDecisionId` over `(project, run, model, authorized asset keys)` instead of trusting
a supplied one, compares any claimed project/run id and refuses a mismatch, records the bound decision in `project_image_authorizations`, and **consumes it once**
(idempotent for the same decision id, so a resume continues rather than wedging; a different
decision id is refused). The
claim RPC independently requires a consumed authorization for the asset key, so no code
path — a Coder prompt, a replayed plan, or a second worker — can reach the provider without
it. When migration 92 is absent the stage reports `authorization_unavailable` and generates
nothing; it never falls back to un-authorized generation.

`src/lib/images/service.ts` runs one bounded stage inside the existing durable run,
between the persisted plan and the first code batch: it persists the approved plan and its
asset rows, **claims** each asset in the database before the paid call, validates the
returned bytes (PNG/JPEG signature, size), uploads them to the public-read
`project-images` bucket at a server-derived `<project_id>/<run_id>/<asset_key>.<ext>`, and
only then writes `ready` through `complete_image_asset`. A finished row is reused instead
of regenerated on resume; a claim held by another worker yields no provider call; the
stage stops at its own deadline slice, concurrency limit, attempt cap and approved count,
and reports what is pending truthfully. Provider cost is recorded per attempt with
`cost_known`; a timeout stays `uncertain` with a NULL cost. **No credit is reserved,
charged, refunded or settled for an image** — this adds no charging policy and alters no
credit, payment or pricing table. The coding prompt lists only persisted URLs, and a
deferred or failed placement is named as unavailable so the generated page keeps its slot
with a placeholder instead of inventing a URL; `preview.html` never references remote
images at all.

### Credits (opt-in foundation)

`supabase/migrations/31_credit_foundation.sql` adds authoritative, append-only credit
accounting for generation runs. It is **OFF BY DEFAULT**: nothing is charged unless
`MAVLY_CREDITS_ENABLED` is truthy, an explicit `MAVLY_CREDITS_PROJECTS` cohort exists, and
`MAVLY_CREDITS_GENERATION_COST` is a whole number between 1 and 100000. Credited projects
must also be explicitly worker-dispatched and have a matching service-managed
`credit_project_policies` row; the database policy is an independent write guard and must
be disabled only after all runs/holds are drained. Projects outside the enabled database
policy retain the existing generation behavior.

- **Tables:** `credit_accounts` (whole-credit `balance_credits`/`reserved_credits`, both
  `bigint`, with `balance >= reserved >= 0`), service-managed `credit_project_policies`,
  `credit_reservations`, `credit_ledger` (append-only; an UPDATE/DELETE raises),
  `ai_cost_rates` (empty by default) and `ai_usage_attempts` (per provider attempt). USD is
  `numeric(20,9)`; credits are never stored as floating point.
- **Atomic admission:** `create_generation_job_with_credits` calls the existing
  `create_generation_job` and then takes the hold in the SAME transaction. It is
  service-role-only, verifies project ownership and the database policy's fixed price, and
  requires worker dispatch. Insufficient available credits RAISE, rolling back the job
  insert, so no orphan run or partial reservation exists. The RPC also rejects a reused
  idempotency key whose prompt/model differ (`idempotency_key_reused`). A database trigger
  blocks authenticated direct use of legacy generation admission/resume RPCs on enabled
  credit projects.
- **Lifecycle:** reserve at admission; `settle_generation_reservation` consumes the hold
  only when the run is finished, `status = 'done'` and `stage = 'completed'`;
  successful runs can be settled by the worker or owner reconciliation.
  `release_generation_reservation` is service-role-only and returns the hold only for a
  terminal unsuccessful run. A service-role terminal handler atomically writes failed or
  cancelled state and releases; worker settlement/release is recoverable through the
  durable sweep. Only a `reserved` row is acted on, so duplicate settlement/release is
  harmless.
- **Resume:** `resume_generation_job_with_credits` reopens a failed/interrupted run and
  is service-role-only, verifies owner/policy/cost and requires worker dispatch. It takes a
  fresh hold only when the previous hold was released. A duplicate resume of a run that is
  still active is refused (`run_active`) without starting or charging a second execution;
  a terminal run whose hold was never released has that hold released in the same
  transaction before the new one is taken (one live hold per run is a partial unique
  index). A resumed run can never start unpaid.
- **Refund:** `refund_generation_reservation` is **service-role only** and audited. No
  automatic customer refund policy is invented; a refund is an operator action.
- **Recovery:** settlement/release follow the fenced terminal run write. A crash between
  them is repaired by the durable worker's `maintain_credit_reservations` sweep and by the
  owner's bounded `reconcile_owner_credits` on the balance read. That sweep also runs
  `release_orphaned_credit_reservations`: a deleted project cascades its runs, and a hold
  keyed to a run that no longer exists could otherwise never be settled or released, so it
  is returned with a ledger entry after a one-hour grace window. The launch path releases
  the hold itself before it deletes a project it just created.
- **Usage metering:** `record_ai_usage_attempts` derives one row per provider attempt from
  the server-written `project_runs.provider_attempts` (no client payload). Cached-token
  fields are recorded when the provider reports them. `actual_cost_usd` is the
  provider-reported cost only; `estimated_cost_usd` exists only when an operator has
  installed a row in `ai_cost_rates`. A timeout/network failure after dispatch is
  `uncertain = true`, never zero.
- **Access:** authenticated users may SELECT only their own account/ledger/reservations/
  usage rows and call owner-checked successful settlement, balance and reconciliation
  RPCs. They have no INSERT/UPDATE/DELETE grant on credit tables and cannot directly
  admit, resume, release or terminalize a credit run. An enabled database policy blocks
  authenticated legacy run writes. Credit admission/resume, failure/cancellation release,
  grants/refunds, per-role usage writes and the worker sweep are service-role only.
- **Funding is not implemented in the product.** There is no Mavly credit-pack or
  subscription grant flow: credits can only be created by the service-role `grant_credits`
  RPC (an operator or a future payment integration). Enabling a charge before granting
  credits therefore refuses generation with `402 INSUFFICIENT_CREDITS`. This is a known
  product gap, not a hidden default.

Not verified live: migration 31, its RLS/RPCs, settlement under a real Supabase session,
and the workspace balance indicator have not been exercised against a database.

### Restore points

`supabase/migrations/05_restore_snapshots.sql` adds:

- `project_snapshots` — the metadata of one recovery point: the project, the owner,
  the run, the kind (`baseline`, `result`, `pre_restore`, `import`, `manual`), a
  description, a content hash, the changed paths and the restore bookkeeping;
- `project_snapshot_files` — the COMPLETE file state of that point, one row per
  path. A diff could not be replayed onto a state that has since diverged; a file
  set can;
- `project_messages.restore_snapshot_id` — the link that binds the chat's
  "Restore Code" action to one execution.

Every completed AI execution that changes the source captures the state it started
from (`baseline`) and the state it produced (`result`). The chat renders the
**Restore Code** action on the message that carries the baseline, and restoring it
puts the project back exactly as it was: added files are removed, changed files are
rewritten, deleted files come back. The restore captures the pre-restore state
first, so a restore is itself recoverable, and a stale restore (the project changed
since the recovery point was opened) is refused with `409 SOURCE_CONFLICT`.

This is Mavly's own recovery mechanism. It does not depend on GitHub, on a
deployment, or on any external service.

### GitHub

`supabase/migrations/06_github_integration.sql` adds `github_connections` (the
user's encrypted OAuth token), `github_oauth_states` (single-use PKCE state) and
`github_repository_connections` (which repository and branch a project is connected
to).

The integration is a **GitHub App used with user-to-server tokens**: the user
authorizes Mavly in GitHub's own screen, Mavly stores that user's token encrypted
with `MAVLY_INTEGRATION_ENCRYPTION_KEY`, and every repository operation runs as that
user. It is not a personal access token of the platform owner.

Repository discovery is installation-scoped: Mavly lists the user's installations and
then each installation's repositories. A user access token cannot use `/user/repos` to
see repositories outside the installation selection. Repository-creation failures report
the runtime App ID/slug, installation URL and approved installation permissions, and
distinguish a missing installation, a suspended installation, and a stale permission
approval without exposing a token.

Implemented under `/api/integrations/github/`: start, status, repositories, branches,
connect, disconnect, push and import; the callback is `/auth/github/callback`.

- A push builds ONE tree and ONE commit on top of the branch's current head and
  moves the reference with `force: false`. A branch that moved is reported as a
  conflict — with an explicit, separate confirmation before committing on top of it.
  History is never rewritten and a push is never automatic.
- An existing repository can connect only to a branch GitHub reports. A genuinely
  empty repository is detected from an empty branch list plus repository metadata
  (`size === 0` and no `pushed_at`); it connects to an intended branch name and is
  marked `first_push_pending`. The first successful push creates the initial tree,
  commit (`parents: []`) and ref; import is disabled until that branch exists. Mavly
  never claims an uncreated branch exists or creates an empty placeholder commit.
- An import answers its PLAN first (added / modified / removed) and replaces the
  project's source only after the user confirms. The project's current source is
  captured as a recovery point before anything is written. An import never starts the
  agent and never publishes.
- A file-inclusion policy refuses environment files, private keys, dependency
  directories, build output and caches, oversized files, and anything that looks
  like a credential — in both directions.

### Figma

`supabase/migrations/08_figma_integration.sql` adds `figma_connections`: one
encrypted personal access token per project, plus the Figma account metadata used
for display. The table inherits ownership from `public.projects` through RLS.

The user creates a token in Figma with `current_user:read` and
`file_content:read`. Mavly validates it against `GET /v1/me` before storing it,
encrypts it with `MAVLY_INTEGRATION_ENCRYPTION_KEY`, and never returns it to the
browser. `GET …/figma/status` can optionally re-verify the token; an invalid token
is reported as `tokenValid: false`, not silently discarded. Connect and disconnect
are under `…/projects/{id}/figma/*`; the account-level validation endpoint is
`POST /api/vcaas/figma/validate`.

When an agent prompt contains a Figma link, `run-agent.ts` reads the selected frame
through `src/lib/integrations/figma/*` and injects a bounded text summary of its
layout, typography, colours and copy. A file-level link is resolved only when the file
has one top-level design; ambiguous files fail with a request for a frame link rather
than sending a partial page index. It does not download images, nothing from Figma is executed,
and the stored token never reaches the model or a log.

### Generation

- Website and native Android source generation use OpenRouter only, fixed to
  `deepseek/deepseek-v4.1-flash`. Access remains unverified, so launch, resume and worker
  dispatch fail closed and the adapter sends no request. No tier, specialist model,
  environment override or fallback is supported.
- Every outbound call is one durable provider-attempt row. Migration 86 records its
  Mavly attempt id, transport request id, OpenRouter response/generation ids, reported
  upstream provider, requested output ceiling, stage/batch/retry context, timing,
  tokens and provider-reported cost; absent cost remains NULL, never zero. OpenRouter
  documents one response `gen-…` id that also identifies its generation record, so
  Mavly copies that observed id into both response/generation fields and never uses
  it as a transport request id or invents a second id. OpenRouter generation records
  and upstream routing are not counted as extra Mavly attempts.
- The run plans a manifest, then requests bounded file batches. The model must return JSON
  with full file contents; one focused repair is made per malformed/empty response.
- `finish_reason: "length"` is always a failure. The truncated response is discarded, the
  batch is split, and prior validated batches remain checkpointed. A `preview.html` that is
  not a structurally complete document (`src/lib/preview-document.ts`) is also refused
  before persistence, even when the JSON envelope parsed.
- One run has one absolute deadline (`src/lib/ai/budget.ts`): a finalization reserve is
  never spent on a provider call, every attempt is planned against the time actually left,
  and an attempt is not started below the minimum useful window.
- Paths are sanitized, `.env`/`.git`/`node_modules`/build output are refused, and per-file
  and total size caps apply before anything is written.
- New projects must include `package.json`, `app/layout.tsx`, `app/page.tsx` and
  `preview.html`.
- The agent runs after the HTTP response via Next.js `after()`; the UI polls the durable
  stage and checkpoint counts. `after()` is not a worker: a terminated invocation leaves an
  unfinished run that `agent/resume` can reopen, and nothing restarts it automatically once
  the invocation has ended. Within one inline invocation, one bounded continuation may run
  immediately for a timeout, transient failure or truncation, reusing the persisted
  manifest and verified checkpoints; the durable worker keeps its own retry/lease path.

---

## 3. What remains unavailable

Every path below still authenticates, checks ownership where applicable, and then answers
the explicit 503. No mock data, fabricated id or fake success is returned.

| Area | Examples |
| --- | --- |
| Uploads | Generic object upload and any use of browser-supplied `inputFiles` as evidence remain unavailable; the implemented chat attachment route above is the only file-ingest path. |
| Rebuild / runtime | `rebuild`, `rebuild/status`, server wake, agent stop/clear-context |
| Dynamic deploy / hosting | Mavly does not provide customer Vercel or shared static hosting. Railway customer hosting is enabled by `MAVLY_RAILWAY_HOSTING_ENABLED` with an optional `MAVLY_RAILWAY_PROJECTS` canary; generated source execution remains on the customer's Railway service, not a Mavly host. |
| Versions / visual edits | versions, Git diff, `/api/visual-edit/.../apply` |
| Data platform | database browsing, arbitrary SQL execution, manual schema editing, backups, backup download. Managed additive migrations for generated apps are implemented server-side (Phase 14), but no dashboard exposes them and no destructive change is supported. |
| Integrations | Environment files remain unavailable. Customer-owned domains are implemented on Railway with ownership TXT proof, exact DNS/TXT instructions, Railway DNS/certificate state and Mavly's HTTPS probe; Mavly does not write the customer's DNS zone. Project secrets are stored and managed (see above) but not injected into generated sites. |
| Account/product | usage, credits, payments, the platform-wide Render generation worker, mobile builds, visitor analytics, webhooks |
| Project transfer | export, import, duplicate |

Those routes return:

```json
{
  "ok": false,
  "error": "The Mavly backend is not implemented yet.",
  "code": "BACKEND_NOT_CONFIGURED",
  "data": null
}
```

with HTTP **503** and `cache-control: private, no-store, max-age=0`.

---

## 4. Response and failure behaviour

- **Unauthenticated:** `401 UNAUTHENTICATED`.
- **Malformed project id:** `400 VALIDATION`.
- **Foreign / unregistered project:** the same non-enumerating `403 FORBIDDEN`.
- **Ownership lookup failure:** `500` (fail closed).
- **Unknown API path:** `404 NOT_FOUND` from the scope allowlist.
- **Authenticated, authorized, unimplemented:** `503 BACKEND_NOT_CONFIGURED`.
- **Agent run conflicts:** `409`; stale in-flight runs are closed after ten minutes.
- **Missing OpenRouter key:** `503 BACKEND_NOT_CONFIGURED`, before any project is created or run admitted.
- **Supabase integration not configured:** `503 SUPABASE_INTEGRATION_NOT_CONFIGURED`.
- **Not connected / reconnect required:** `409`; no upstream call is attempted after a
  terminal refresh failure.
- **OAuth state missing or expired:** `400`; the callback redirects with a stable reason.
- No secrets, stack traces, token ciphertext or filesystem paths are returned in API
  responses.

---

## 5. Security invariants

1. Identity comes from `getCurrentUser()` / `resolveVcaasContext()`, never from a cookie's
   presence, URL, body or header.
2. Project access is an owned row read through the caller's RLS client. Missing and foreign
   rows are indistinguishable.
3. `OPENROUTER_API_KEY` is server-only; it serves active generation and the separate image
   feature. Only the `NEXT_PUBLIC_*` Supabase/URL values are public. No secret is committed.
4. The OpenRouter chat-completions and image URLs are constant. Route parameters only select a Supabase
   row after ownership is proved.
5. Generated output is text. It is validated and stored; it is never imported, transpiled,
   evaluated or executed on a Mavly host. The only exception is the opt-in verification
   build, which runs only inside an isolated provider microVM on a validated immutable
   snapshot with restricted egress and no project/service credentials. Generated website
   imagery is public content in the public-read `project-images` bucket at a server-derived
   path; its plan/asset rows stay owner-only through `projects` RLS, and no project file,
   secret, provider credential or APK is ever written there.
6. The preview has a CSP `sandbox` without `allow-same-origin`, plus `default-src 'none'`,
   inline-only scripts/styles and `frame-ancestors 'self'`. It cannot act as the signed-in
   user.
7. Child-table RLS requires an owned `public.projects` row. The only privileged client is
   the durable worker's (`src/lib/supabase/worker.ts`), confined to the worker orchestrator,
   Render worker entrypoint and the verification tick it invokes. `project_verifications`
   exposes only an owner SELECT policy and owner cancellation; all other mutations are
   service-role RPCs.
8. Mavly sign-in OAuth still sends no custom `state`, and its callback stays a bare
   `/auth/callback` with the destination in the `mavly_oauth_next` cookie.
9. Customer-owned Supabase uses **Management API OAuth** (`api.supabase.com`), not
   Supabase Auth's OAuth 2.1 server. Mavly sign-in remains the internal `/auth/callback`
   OAuth path only. The two are separate flows and must not be merged.
10. Integration tokens where implemented are AES-256-GCM ciphertext with
    user/purpose associated data. `MAVLY_INTEGRATION_ENCRYPTION_KEY` and the OAuth client
    secret are server-only. Tokens never reach the browser.
11. A Supabase OAuth token is bound by AAD to `supabase-oauth:<purpose>:<userId>:<projectId>`,
    so an access token, a refresh token and a PKCE verifier are mutually undecryptable and a
    ciphertext cannot be moved between users or projects. A `pending_selection` row holds a
    token but authorizes nothing: the broker refuses it until a project is chosen.

---

## 6. Files involved in implemented features

- `src/lib/ai/models.ts` — text-model catalog, default resolution, task routing scaffold.
- `src/lib/ai/image-models.ts` — the one-entry image-model catalog (locked Recraft slug,
  verified aspect-ratio enum, $0.007/image) and image-request validation.
- `src/lib/images/policy.ts`, `manifest.ts`, `prompt.ts`, `service.ts`, `store.ts`,
  `asset-store.ts` — planning-driven website imagery: backend-owned limits and approval,
  plan validation, prompts, the bounded stage, the migration-33 RPC wrappers and Storage.
- `src/lib/ai/openrouter-images.ts` — the image API client (`/api/v1/images`), response
  validation and bounded retry. Server-only key.
- `src/lib/mavly/image-limits.ts` — best-effort per-user/per-instance request admission.
- `src/lib/image-generation-options.ts` — aspect-ratio/format constants shared by the
  server validation and the workspace panel.
- `src/lib/ai/chat-contract.ts` — the provider-neutral chat-completions contract used by
  OpenRouter: result types, response parsing, token/cost extraction and failure
  classification. Pure.
- `src/lib/ai/openrouter.ts` — the default OpenRouter chat-completions call, its streamed
  transport (idle-progress and absolute caps), catalog gate and redacted failures;
  server-only key.
- `src/lib/ai/stream-contract.ts` — pure SSE accumulation and the strict completion
  verdict (partial text is never a result).
- `src/lib/ai/provider.ts` — the fixed OpenRouter boundary for completion calls and
  configuration errors.
- `src/lib/ai/agent.ts` — prompt, JSON parsing/repair, path and size validation.
- `src/lib/project-rules/` — server-authored website rules, safe scope classification,
  untrusted work-history/prompt framing, deterministic selection styling and persisted
  control-file operations.
- `src/lib/mavly/store.ts` — Supabase persistence through the caller's client.
- `src/lib/mavly/run-agent.ts` — claim → baseline → checkpointed batches → complete/fail.
- `src/lib/ai/retry.ts` — bounded retry/backoff/`Retry-After`.
- `src/lib/mavly/checkpoints.ts` — verification of resumed batch hashes.
- `src/lib/mavly/api.ts` — implemented route handlers and response mapping.
- `src/lib/mavly/snapshots.ts` — restore-point storage and the content hash.
- `src/lib/runtime/` — generated-project runtime detection (App Router only), package
  manifest validation, the bounded build plan and the fixed loopback runtime start.
- `src/lib/sandbox/adapter.ts` — provider-neutral verification operations and typed
  failures.
- `src/lib/sandbox/vercel-sandbox.ts` — the Vercel Sandbox microVM adapter (upload,
  detached commands, logs, destruction). `src/lib/sandbox/e2b.ts` is a typed
  `not_implemented` stub; there is no local fallback.
- `src/lib/sandbox/policy.ts` — snapshot/path/secret/hash validation, script safety,
  fixed runtime/health commands, egress allowlist and diagnostics redaction.
- `src/lib/sandbox/state.ts` | `config.ts` | `store.ts` | `enqueue.ts` |
  `verification.ts` — the public result model and budgets, opt-in verification/repair
  configuration, fenced persistence, idempotent enqueue and the bounded tick.
- `src/lib/sandbox/repair.ts` — bounded repair eligibility, context, protected-path
  refusal, response parsing and one provider call per attempt.
- `supabase/migrations/17_verification_sandbox.sql` — verification table, leases, fenced
  completion, recovery, orphan cleanup, owner cancellation and schema marker 17.
- `supabase/migrations/19_runtime_verification.sql` — runtime/health/preview/repair state,
  the runtime-enforced `passed` rule and schema marker 19.
- `docs/architecture/phase-3-verification-sandbox.md`,
  `docs/architecture/phase-4-runtime-verification.md` and
  `docs/runbooks/verification-sandbox.md` — baseline, current design and operator runbook.
- `src/lib/mavly/restore.ts` — the restore itself, with its recovery point.
- `src/lib/integrations/github/` — the GitHub App client, the file policy and the
  store.
- `src/lib/integrations/figma/` — the Figma PAT client, encryption, store, live
  validation and bounded design-context reader.
- `src/lib/figma-url.ts` — pure Figma link parsing shared by the composer and server.
- `src/lib/github-client.ts` — the browser's GitHub catalog (no credential).
- `src/app/api/vcaas/[...path]/route.ts` — auth/scope/ownership, then dispatcher or 503.
- `src/app/api/vcaas/source-code/[projectId]/route.ts` — generated ZIP.
- `src/app/api/preview/[projectId]/[[...path]]/route.ts` — sandboxed preview.
- `supabase/migrations/03_ai_builder.sql` — tables, indexes, RLS and update policy.
- `supabase/migrations/04_supabase_integration.sql` — connection/state tables and RLS.
- `supabase/migrations/07_project_deployments.sql` and
  `supabase/migrations/13_deployment_unpublish.sql` — historical deployment mapping/status
  schema retained for existing rows; customer Vercel publishing is retired.
- `supabase/migrations/08_figma_integration.sql` — the encrypted per-project Figma
  connection, with ownership inherited from `public.projects`.
- `supabase/migrations/09_mavly_deployment_domains.sql` — Mavly hostname and domain
  verification state on the deployment mapping; legacy rows stay NULL.
- `src/lib/mavly-hostname.ts` — pure `<project-id>.mavly.xyz` derivation.
- `src/lib/vercel/` and legacy Vercel deployment code — retained historical implementation;
  customer Vercel publish, polling, rollback and takedown are refused at the API boundary.
- `src/lib/deployments/store.ts` — RLS-scoped historical deployment persistence.
- `src/lib/deployments/service.ts` — Railway customer-hosting orchestration plus retired
  Vercel/shared-hosting guards and historical status projection.
- `src/lib/project-activity.ts` — shared project-activity types and range helper.
- `src/lib/agent-activity/` — the truthful execution-activity journal. Migration 80 is the
  append-only, owner-readable event table; migration 89 adds one service-role-only,
  lease-fenced RPC that locks the run, allocates the next sequence from durable history
  and inserts in one transaction. The emitter has no in-process sequence counter, and
  duplicate delivery is reported truthfully instead of as a fresh insert. The RPC uses
  the same lease-token/claim/expiry fence as `persist_generation_batch`; it does not
  compare a provider-attempt counter. Terminal activity is published before the fenced
  terminal run write. Migration 89 must be applied before deploying this emitter; it is
  additive and does not rewrite 80. No live migration, database or worker behavior has
  been verified here.
- `src/components/workspace/v2/ProjectActivityModal.tsx` — real generation-run activity panel.
- `.env.example` — model placeholders plus server-only integration encryption keys
  placeholders. It contains no real secrets.

The Totalum client `src/lib/vcaas-server.ts` remains deleted and must not be recreated.

---

## 7. Remaining references and limitations

- `src/lib/vcaas.ts` remains the same-origin client catalog. Its comments and some response
  types still describe the former platform.
- Some UI copy and billing links still name Totalum. They are display text, not runtime
  dependencies, and are intentionally untouched until a UI task covers them.
- Chat attachments remain the file-ingest path used by generation: the model receives
  server-extracted text and bounded vision images from the immutable run binding, never
  browser-supplied evidence. A separate additive generic storage layer now exists under
  `/api/storage/*` (migration 95, `MAVLY_FILE_STORAGE_ENABLED`, off by default). It has
  its own private/public buckets, quota transactions and lifecycle, but no workspace UI,
  and it is not wired into attachments, generated images or snapshots; those paths remain
  unchanged. See `FILE_STORAGE_AUDIT.md` and `FILE_STORAGE_REMAINING_RISKS.md`.
- The preview is static. Editing source files does not rebuild or rerun the generated app;
  `preview.html` must itself be regenerated by the agent for a visual change. An imported
  static site is served as-is; a framework entry point that needs a build is reported as
  unsupported.
- `rebuildRequired` is `false` after a file save because there is no rebuild service.
- Migrations are not applied automatically. Apply `03_ai_builder.sql` before using the
  builder, `04_supabase_integration.sql` before using the Supabase connection. Migrations
  `07`, `09`, `13`, `14` and `15` are retained historical customer-hosting schema; they do
  not enable the retired Vercel/shared-hosting paths. Apply
  `16_durable_generation_worker.sql` before enabling the durable worker,
  `17_verification_sandbox.sql` (after 16) and then `19_runtime_verification.sql` (after
  17) before enabling verification, and
  `08_figma_integration.sql` before using Figma. Apply
  `30_managed_backends.sql` after `29_multi_agent_orchestration.sql`,
  `35_managed_backend_runtime.sql` after 34 and 30, and
  `37_managed_backend_enrollment.sql` after 35, before enabling managed Neon
  provisioning and the generated-app data API; all three also require the approved Neon
  Agent Plan enrollment and server-only operator configuration (including
  `MAVLY_APP_GATEWAY_ORIGIN` and `MAVLY_MANAGED_BACKENDS_RPC_SECRET`).
- **Managed backend authorization is database-backed as of migration 37.** Enrollment
  (`project_managed_backend_enrollments`) is a separate state machine from the backend
  lifecycle (`project_managed_backends`): enrollment answers "may this project have a
  database?", lifecycle answers "what is the state of the database it has?". A trusted
  server-side policy engine decides enrollment; model output, browser input and a project
  UUID alone are never authorization. Leaving `MAVLY_MANAGED_BACKENDS_ENROLLMENT_MODE`
  unset preserves the legacy `MAVLY_MANAGED_BACKENDS_PROJECTS` allowlist exactly; setting
  it to any value (including `disabled`) makes the registry authoritative and stops the
  static list from authorizing anything. Rollout cohorts are `disabled` → `internal` →
  `allowlisted` → `percentage` → `general_availability`, and general availability is never
  a default. Percentage assignment is `sha256(salt‖project_id‖project_created_at) mod 100`,
  so raising the percentage only adds projects and lowering it grandfathers existing
  approvals. The worker re-verifies authorization against live rows before every
  provisioning and configuration call, and the SQL create/configure RPCs refuse a
  non-approved project when a registry row exists. Revocation stops future provisioning and
  never deletes a Neon project, schema or customer row. See
  `docs/architecture/phase-14-managed-backend-runtime.md` §10 and
  `docs/runbooks/managed-backends.md` §3a. No live end-to-end verification of enrollment →
  provisioning → gateway has been performed.
- The verification sandbox is off by default, applies only to worker-dispatched runs, and
  is not proven against a live provider by this document. `passed` means the production
  build exited `0`, the validated runtime started on loopback, and a sandbox-local health
  request returned `2xx`/`3xx`; it does not prove correctness, backend execution, a browser
  render, or a hosted preview. Unsupported formats return `unsupported_runtime`. Preview is
  unavailable because no authenticated proxy exists. Bounded repair is separately opt-in
  and never edits `project_files`. Wildcard/plan prerequisites and cost limits remain
  operator decisions; see `docs/runbooks/verification-sandbox.md`.
- Customer Vercel and shared publishing are retired. Railway customer hosting remains
  separately available through the global hosting switch with an optional canary. Existing
  customer Vercel sites and deployment records are not polled or removed by Mavly and
  require manual review.
- The Supabase connection is account-level. It is not linked to individual Mavly
  `projects.project_id` rows, and it grants no SQL/schema/data access in Phase 1.
- The workspace More view supports project metadata editing, project secrets, the derived
  Mavly address and real generation activity. API keys and visitor analytics have no
  local backend and render an explicit unavailable state instead of calling the former
  platform routes. Custom domains are backed by the Railway hosting service; usage and
  payments remain deferred with the
  credits/billing scope. The former scheduler, mobile-builds and runtime-logs sections
  were removed from More; Android source generation and its debug build remain.
- Project secrets require `supabase/migrations/11_project_secrets.sql` and the server-only
  `MAVLY_PROJECT_SECRETS_ENCRYPTION_KEY` (32 random bytes, base64). The migration and key
  are not applied automatically.
- Production website/Android generation uses server-only `OPENROUTER_API_KEY` from the
  Railway worker runtime; the key used by Vercel-hosted image/inline paths is independently
  scoped and does not prove Railway model access. The worker checks OpenRouter's
  authenticated non-generation model listing for the exact approved ID before claiming;
  the text adapter also requires fresh access evidence before a paid completion. Migration
  68 is not applied and no live Railway diagnostic was run. Do not copy credentials between
  services without owner approval.
- Verification requires the durable-worker prerequisites plus
  `MAVLY_VERIFICATION_SANDBOX_ENABLED`, an explicit `MAVLY_VERIFICATION_SANDBOX_PROJECTS`
  cohort, `MAVLY_VERIFICATION_SANDBOX_PROVIDER=vercel`, and either `VERCEL_OIDC_TOKEN` +
  `VERCEL_PROJECT_ID` or the access-token triple `VERCEL_TOKEN` + `VERCEL_TEAM_ID` +
  `VERCEL_PROJECT_ID`. All are server-only. A half-configured deployment disables
  verification and leaves generation unchanged; `e2b` is not implemented. Bounded repair
  is separately opt-in through `MAVLY_VERIFICATION_REPAIR_ENABLED` and
  `MAVLY_VERIFICATION_MAX_REPAIRS` (`0..2`, default 1) and also needs `OPENROUTER_API_KEY`; it
  never changes whether verification itself is configured.
- Image generation is operator-cost-bearing but user-unbilled: it uses a runtime-local
  `OPENROUTER_API_KEY` and is outside the generation credit foundation. The Railway
  generation worker and Vercel-hosted platform paths may have separately scoped keys;
  success in one runtime does not prove access in the other. Pricing
  images is a separate product decision; no image charge was invented. The standalone
  `/images/generate` route persists nothing and has no caller. Planning-driven website
  imagery is the persisted path: it needs `MAVLY_IMAGE_PLANNING_ENABLED`, migration 33 and
  the model's verified provider price ($0.007/image) as an operator budget; nothing about
  it is charged to user credits.
- A real Supabase OAuth app is required. Scopes are app-level:
  `organizations:read` and `projects:read`.
- Changing `MAVLY_INTEGRATION_ENCRYPTION_KEY`, the OAuth client ID or the OAuth app makes
  stored connections undecryptable; users must reconnect.
- Text generation uses only the fixed `deepseek/deepseek-v4.1-flash` catalog entry and remains
  blocked in production until fresh Railway evidence is stored; exact deployed access is
  unverified. Image generation remains on its separate FLUX image API and catalog.

---

## 8. Historical verification results at disconnection time (exact)

These results belong to the earlier disconnection task. They are **not** a verification of
the AI builder or the Supabase connection, neither of which has been run under this
document.

| Check | Command | Result |
| --- | --- | --- |
| Install | `npm ci` | 467 packages installed; 10 pre-existing advisories reported |
| Unit tests | `npm test` | **152 tests, 152 pass, 0 fail** |
| Typecheck | `npx tsc --noEmit` | **Pass** (no output) |
| Lint | `npm run lint` | **0 errors**, 16 warnings (all pre-existing unused disable directives) |
| Production build | `npm run build` | **Pass** |
| Homepage smoke | `GET http://localhost:3010/` | `200 text/html` |
| Sign-in page smoke | `GET /login` | `200 text/html` |
| Signed-out dashboard | `GET /dashboard` | `303` → `/login?redirect=%2Fdashboard&error=not_configured` |
| Config contract | `GET /api/config` | `200` → `{"ok":true,"data":{"configured":false}}` |
| Anonymous backend call | `GET /api/vcaas/projects` | `401` → `{"ok":false,"code":"UNAUTHENTICATED"}` |
| Anonymous project read | `GET /api/vcaas/projects/demo` | `401` → `UNAUTHENTICATED` |
| Anonymous source download | `GET /api/vcaas/source-code/demo` | `401` → `UNAUTHENTICATED` |
| Anonymous preview | `GET /api/preview/demo` | `401` → `UNAUTHENTICATED` |
| Anonymous visual edit | `POST /api/visual-edit/demo/apply` | `401` → `UNAUTHENTICATED` |

**Ongoing rule:** agents must not run tests, lint, typecheck, builds, dev/start servers,
browser automation or smoke probes. The human developer runs those checks before merge.
Static inspection and `git diff` remain allowed. See `AGENTS.md`
("Non-negotiable verification policy").

---

## 9. Next steps

1. Apply `03_ai_builder.sql` and `04_supabase_integration.sql`; run the human verification
   suite.
2. Run a real OAuth check with a configured Supabase app: connect, discover, select,
   refresh, disconnect and confirm revocation.
3. Verify any future OpenRouter model IDs against the official OpenRouter model catalog
   before adding them to `src/lib/ai/models.ts`.
4. Add a real build/run sandbox if generated backends must execute; do not fake it.
5. Implement uploads and rebuild status only behind explicit product approval. Customer
   Vercel and shared-host publishing are retired; preserve the Mavly Vercel platform and
   Vercel Sandbox consumers.
6. Update remaining Totalum UI copy in a dedicated UI pass.
