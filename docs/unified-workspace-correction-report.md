# Mavly — Unified Conversational Workspace Correction

## 1. Root cause of the conversations RLS failure

`supabase/migrations/78_conversation_sessions.sql:7-18` creates `public.conversations` with `user_id uuid not null references auth.users(id)` and **no default**. Its INSERT policy (`78:30-33`) is:

```sql
with check ((select auth.uid()) = user_id)
```

The application inserted only `title` and `preferred_language` (`src/lib/conversations/store.ts:36-47`), so the proposed row had `user_id = NULL`. For an authenticated caller, `auth.uid() = NULL` evaluates to `NULL`, not `TRUE`, and PostgreSQL enforces `WITH CHECK` before other constraints. The result was the reported RLS violation rather than a not-null violation.

The API had already verified the caller through `resolveVcaasContext()` (`src/app/api/conversations/route.ts:29-31`) but discarded `auth.team.userId` before calling `createConversation`. The `UNKNOWN` code came from the store's catch-all mapping of every database error (`store.ts:47`), not from an unknowable cause.

**Fix:** `createConversation` now takes a server-verified `ownerUserId` and inserts `user_id`. The route passes `auth.team.userId`. No client-provided owner id is accepted; no policy, grant or RLS setting was changed; no migration was created or executed.

## 2. Why `/chat` was incorrectly introduced

The intelligence transformation added a second product surface: `src/app/chat/page.tsx` rendered `ConversationWorkspace`, which created rows in migration 78's tables and explicitly never created a project or dispatched generation. A `Chat` link was added to the dashboard header. That split the user's journey into a chat-only page and a separate builder workspace, contradicting the product requirement that conversation be native to the workspace.

## 3. Navbar and routing changes

- Removed the `Chat` link from the Dashboard header (`src/components/builder/BuilderDashboard.tsx`).
- `src/app/chat/page.tsx` is now a `permanentRedirect("/dashboard")` stub. Existing bookmarks land on the single composer; no duplicate page renders.
- No floating chat entry point or replacement navigation was added.
- The legacy `/chat?id=…` query is intentionally dropped: migration 78's conversations have no project id, so forwarding it would invent a relationship that does not exist.

## 4. Workspace lifecycle changes

- New pure projection `src/lib/workspace/presentation.ts` derives one of `CONVERSATION_ONLY`, `GENERATION_IN_PROGRESS`, `PROJECT_PREVIEW`, `PROJECT_EDIT_IN_PROGRESS`, `ERROR_RECOVERY` from existing durable facts. It is exposed as `data-workspace-state` on the workspace root and cannot start, stop or alter a run.
- New `src/app/conversation/[conversationId]/page.tsx` is a conversation-only **workspace session**, not a second chat product: ChatPanel on the left, ambient panel on the right, same mobile Chat/Preview switch as the project workspace.
- `src/lib/workspace/initial-route.ts` classifies the dashboard's first message with a deterministic, script-agnostic safety floor. Greetings, social phrases and "what can you do" open a conversation session; build requests open the existing project pipeline. The original message is preserved verbatim.
- `src/app/project/[projectId]/page.tsx` now asks `POST /api/projects/{id}/conversation` before `agent/start`. CHAT, CLARIFY, EXPLAIN and PROJECT_QUESTION answers are persisted and rendered in ChatPanel; no run starts and the website preview stays visible. Real edits fall through to the unchanged `agent/start` pipeline.
- The first message is stashed under `mavly:pendingConversationMessage:<id>` and consumed once by the conversation workspace, with a ref guard and immediate `removeItem`, so it is neither lost nor sent twice.

## 5. Conversation-only behavior

No project row, generated file, generation job, worker invocation or credit reservation is created. ChatPanel is immediately usable. Conversation rows and messages use the existing migration 78 tables and the existing RLS-scoped store. The workspace initializes or resumes the conversation automatically; there is no New button before the first message.

## 6. PreviewPanel's visual states

1. **Conversation-only:** `src/components/conversations/ConversationAmbient.tsx` renders a continuously running orbit of soft orbs, a dot grid and a caption. It is keyed to mount state, so sending a message does not restart it. CSS is isolated in `src/app/globals.css`, with `prefers-reduced-motion` support and a mobile breakpoint.
2. **Generation:** the existing `GenerationCanvas` remains in `PreviewPanel` with its original props, timing, transitions and lifecycle.
3. **Website preview:** an existing project's website stays visible during ordinary conversation; no ambient overlay and no preview reload.

## 7. Generation animation preservation

`GenerationCanvas.tsx`, its CSS animations, `PreviewPanel.tsx`'s canvas gate, `ThinkingStream.tsx` and `useRunProgress.ts` were **not modified**. The ambient component does not import or render `GenerationCanvas`. A regression test asserts that isolation.

## 8. Persistence changes

Conversation-only sessions persist through the existing `/api/conversations` routes and migration 78 tables, now with the correct owner. Reloading `/conversation/{id}` re-reads both the conversation and its messages through the RLS-scoped store. Project-backed sessions keep their existing `project_messages`, snapshots, versioning and ownership guarantees.

## 9. Authentication and RLS corrections

- Owner id comes only from `auth.team.userId` (verified server session).
- `POST /api/projects/{id}/conversation` calls the existing `checkProjectAccess(auth.team, projectId)` before any read or write.
- No RLS policy was weakened; no `WITH CHECK (true)`, anon grant, service-role bypass or client-supplied owner id was introduced.
- API errors are returned as application messages; raw database text is not shown in the conversation workspace UI.
- **Not verified:** live database behavior. No SQL was executed and no live Supabase session was exercised.

## 10. Modified and newly created files

Modified:
- `src/app/api/conversations/route.ts`
- `src/app/chat/page.tsx`
- `src/app/globals.css`
- `src/app/project/[projectId]/page.tsx`
- `src/components/builder/BuilderDashboard.tsx`
- `src/lib/conversations/store.ts`

New:
- `src/app/api/projects/[projectId]/conversation/route.ts`
- `src/app/conversation/[conversationId]/page.tsx`
- `src/components/conversations/ConversationAmbient.tsx`
- `src/lib/workspace/presentation.ts`
- `src/lib/workspace/initial-route.ts`
- `tests/unified-workspace.test.ts`

## 11. Tests and actual results

- `node --import ./tests/register.mjs --test tests/unified-workspace.test.ts`: **7/7 pass**. Covers greetings in multiple scripts, real build requests, all five presentation states, RLS owner payload, `/chat` retirement, ambient isolation, and the non-generating project route.
- `npx tsc --noEmit --skipLibCheck`: **passed**, no output.
- `npm run lint`: **exit 0**, 0 errors, 18 warnings (same pre-existing warning count as before this change).
- `npm run build`: **exit 0**, compiled successfully; `/conversation/[conversationId]` appears in the route manifest.
- `npm test`: **1,625 tests, 1,551 pass, 74 fail**. A stashed baseline run of the same tree produced **1,618 tests, 1,544 pass, 74 fail**; the normalized failure-name lists are **identical** (`diff` exit 0). All 7 new tests pass and no regression was introduced.
- `git diff --check`: **exit 0**.

## 12. Remaining blockers and unverified claims

- No browser interaction was performed. The ten responsive viewport scenarios and live navigation were not exercised in a browser.
- No live Supabase session, RLS insert, migration application or provider call was executed. The RLS root cause is verified from source and migration evidence, not a live database probe.
- The project's locked model and provider were not changed. No billable OpenRouter request was made for this work.
- The generated-project data-model warning is unrelated to this correction and was left untouched, as instructed.
- `src/components/conversations/ConversationWorkspace.tsx` remains on disk but is no longer referenced by any route. It was not deleted because removal was not proven safe for historical data access; it is dead UI code, not a reachable product surface.

## 13. Explicitly preserved features

Dashboard layout and composer design, `◈ 3D` button and its local state, attachments, credits and usage indicators, generation pipeline and worker, queue and Railway identity, snapshots and versioning, PreviewPanel, GenerationCanvas, ThinkingStream, existing generation animation, mobile workspace behavior, project navigation, streaming and error recovery, model/provider policy, auth/session security, RLS policies, billing/credit semantics, hosting/deployment/customer infrastructure, and all historical migrations.
