# Conversation persistence and dashboard history

## 1. Investigation of the disappearing conversation

Conversation `885d52e7-aa61-49d5-b231-6679b61fdeb8` was traced through the code
and the configured Supabase project before any change was made.

- The conversation tables from migration 78 exist and answer RLS-scoped reads
  through the anon key with HTTP 200 and an empty set. An unauthenticated read
  cannot prove whether a private row exists; no authenticated session token was
  available in this workspace, so the exact row's existence could not be proven
  from here.
- The code path that produced the URL is conclusive: `BuilderDashboard` created
  the conversation through `POST /api/conversations`, stashed the first message
  in `sessionStorage`, and navigated to `/conversation/{id}`. The dashboard
  fetched only `vcaasApi.projects.list()` and never called
  `GET /api/conversations`. There was no Conversations section, count, search or
  resume link.
- No code path deleted a conversation on unmount, navigation or browser Back.
  Migration 78's policies provide owner-scoped SELECT and INSERT. There was no
  pagination or ordering defect in the old listing function; it was simply
  never called by the UI.
- The first message was **not** durable at navigation time. It lived only in
  `sessionStorage` until the workspace mounted and sent it. A navigation or tab
  failure in that window could lose the message even though the conversation
  row existed.

**Root cause:** the conversation was undiscoverable, not deleted by navigation.
The dashboard had no conversation listing. The fragile first-message handoff is
a separate reliability defect that has also been corrected. Existing records
were preserved; no SQL was executed against the database.

## 2. Schema changes

New `supabase/migrations/79_conversation_persistence.sql`, additive and
forward-only, applied after 78:

- `conversations`: nullable `project_id` (ownership-matched FK), bounded
  `last_message_preview`, `last_message_at` and a keyset index on
  `(user_id, updated_at desc, id desc)`. The composite FK target is supported
  by a new unique index `projects_project_id_user_id_key`; `project_id` alone
  being the primary key is not a valid target for a two-column FK.
- `conversation_messages`: deterministic `ordinal`, nullable
  `client_message_id`, unique idempotency and ordinal indexes, and a backfill
  of ordinals/previews for historical rows. No row is deleted or rewritten
  beyond filling previously absent metadata.
- `create_conversation_with_first_message(title, message, language, request_id,
  project_id)`: owner-verified atomic insert of the conversation and its first
  user message. A repeated request id returns the original rows.
- `append_conversation_message(...)`: owner-verified message append plus
  bounded preview and `updated_at` in one transaction, with retry idempotency.
- `associate_conversation_project(conversation_id, project_id)`: owner-verified
  association to a project the same user already owns.

All three functions verify `auth.uid()` internally, use a fixed empty
`search_path`, revoke public/anon/authenticated execute before granting only
authenticated execute, and accept no browser-supplied owner id. Migration 78's
RLS policies are unchanged. No service-role path, anon grant, destructive
statement or project/generation/credit table change was introduced.

**Migration status:** written, not applied. The application reports
`MIGRATION_REQUIRED` (HTTP 503) on the atomic paths until it is applied.

## 3. Persistence and API changes

- `POST /api/conversations` now accepts `message` and a UUID `clientRequestId`
  and saves the first message with the conversation before returning. A bare
  create remains available for compatibility.
- `GET /api/conversations` supports `limit`, `cursor` and `search`, returns a
  bounded keyset page with `nextCursor`, and reads only summary columns.
- `GET /api/conversations/{id}` loads the conversation and full ordered history.
- `PATCH /api/conversations/{id}` associates an owned project.
- `POST /api/conversations/{id}/messages` accepts a stable `clientMessageId`,
  returns the original row on retry, and appends through the atomic RPC.
- Titles come from the first user message, with Unicode preserved and an 80
  character limit. Activity ordering uses `last_message_at` then `updated_at`.
- Observability emits allowlisted conversation lifecycle events with durations,
  counts and reason codes; no message content or secret is logged.

## 4. UI changes

- The dashboard now renders a separate Conversations section below Websites:
  count, search, most-recent activity ordering, bounded preview, creation date,
  project/conversation badge, resume link and a dedicated empty state.
- The composer persists the first message before `router.push`. The
  `sessionStorage` handoff is retained only as a legacy drain when a saved
  history is empty; it can no longer duplicate a durable message.
- Subsequent messages no longer insert optimistic local rows; the server write
  is authoritative. Interruptions leave the submitted user message persisted
  and the failed reply absent or marked `error`.
- No navbar Chat button, standalone `/chat`, second workspace, project-count
  mixing, generation animation change, 3D state change or billing change.

## 5. Verification

- `npx tsc --noEmit --skipLibCheck`: exit 0.
- `npm run build`: exit 0, compiled successfully; the conversation routes remain in the manifest.
- `npx eslint` on all changed source and the new test: 0 errors, 0 warnings.
- Focused tests (`conversation-persistence`, `conversation-sessions`,
  `unified-workspace`, `generation-observability`): 30/30 pass.
- Full `npm test`: 1635 tests, 1561 pass, 74 fail. A baseline run of the same
  suite before these changes was 1635/1556/79. The 74 remaining failures are
  pre-existing and unrelated (missing `standard.ts` strategy module, stale
  static-contract assertions against the dashboard and other areas). No new
  failure was introduced by this work; the 10 new tests pass.
- Browser/live database verification was not run. The human developer must run
  the browser Back/Forward/refresh and authenticated RLS checks before merge.
- No SQL was executed and no migration was applied. RLS behavior, live
  navigation persistence and cross-user denial are implemented and statically
  checked but not live-verified.

## 6. Remaining limitations

- Migration 79 must be applied before the new atomic paths work in a deployed
  environment. Until then the API fails closed.
- The exact conversation in the report could not be confirmed present because
  no authenticated Supabase session was available here. Nothing in the code
  deletes it, and the new dashboard will surface it to its owner once migration
  78/79 are applied and the owner signs in.
- Dashboard search filters the loaded page and the server filters each page by
  title/preview; it is not a global full-text search across all history.
- Conversation history is loaded up to 500 messages; older project-backed
  history remains on the existing project API.
