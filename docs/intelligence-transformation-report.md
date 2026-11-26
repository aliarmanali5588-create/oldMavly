# Mavly Intelligence Transformation — Implementation Report

Date: 2026-11-26. Branch: `main`. The committed 3D Studio work (`d2aef47`) was preserved; no unrelated user changes existed at the start.

## 1. Executive summary

Delivered one integrated implementation of the three requested systems:

- **Progressive context retrieval** ranks the current authoritative file set per task and emits a bounded, versioned context plan. It is wired into generation as subordinate evidence; persistence, snapshots and verification still use the full current files.
- **Universal multilingual understanding** uses a canonical 114-language catalogue and a versioned intent contract. Conversation language and website language are separate fields, and the original user message is preserved.
- **Conversational action routing** distinguishes CHAT / CLARIFY from generation actions. A deterministic safety floor prevents greetings and ordinary conversation from reaching the generation queue, credits or worker, even if the model misclassifies them.

Added a conversation-only workspace at `/chat` with additive, owner-scoped persistence (migration 78). No project table, RLS policy, credit path, provider policy, generation pipeline, 3D button or workspace behavior was changed.

## 2. Audit streams and verified root causes

No completed audit artifacts or running audit tasks were present in the workspace or chat history. I closed the evidence gaps with three parallel read-only source investigations:

1. **Context path.** `src/lib/ai/agent.ts` builds prompts from the full authoritative file set; memory selection was opt-in and no task-aware ranking existed. Insertion point: `AgentGenerationInput.retrievalContext` and `additionalEngineeringContext()`.
2. **Multilingual / routing.** `src/lib/mavly/api.ts` admitted a prompt to generation without any intent classification. No language catalogue existed; `src/i18n` only maps UI strings. Insertion point: a separate conversation API, so generation admission remains untouched.
3. **Conversation identity.** `public.project_messages` has a non-null `project_id` FK and owner RLS through `projects`, so a project-less conversation was impossible without a new table. Insertion point: additive migration 78 and RLS-scoped store.

## 3. Final architecture

```
User message
  → /api/conversations/[id]/messages
  → understandAndRoute()  (one bounded call to the locked engineering model)
  → routeAction()         (deterministic safety floor)
  → respondConversationally()  (same provider adapter, no queue/credits/files)
  → conversation_messages (RLS owner-scoped)

Generation run (unchanged pipeline)
  → routeGenerationStrategy()  (existing Standard/3D router)
  → planContext() + renderContextPlan()  (new bounded evidence)
  → existing planner/builder/batches/snapshots/verification
```

## 4. Progressive retrieval

New pure modules: `src/lib/intelligence/context-engine.ts`, `observability.ts`. `planContext()` scores paths, task terms, import dependencies and tests; emits `full` / `summary` / `path` tiers; caps files and characters; reports omitted files and expansion iterations. `renderContextPlan()` emits only selected files. `retrievalMetrics()` feeds the existing structured event channel. `src/lib/mavly/run-agent.ts` computes the plan from `before` and passes it through `retrievalContext`; `src/lib/ai/agent.ts` appends it to the existing bounded engineering-context block.

Measured context improvement: **not measured end-to-end**. The deterministic unit test proves a 4-file task selects at most 2 files and records omissions; no provider run was executed.

## 5. Multilingual understanding

`src/lib/intelligence/languages.ts` contains exactly 114 distinct language codes with script, RTL and transliteration metadata. `contracts.ts` defines `UserIntent` / `LanguageUnderstanding` with original message, detected language, conversation language, website language, requirements, constraints, missing information, clarification question and proposed action. `prompts.ts` sends the catalogue to the locked model and requires JSON; `normalizeIntent()` validates it. `renderLanguageDirective()` enforces response language and independent website content language.

Evaluation status: deterministic routing and contract tests pass for English, Hinglish and Spanish-with-English-website cases. **No model-based evaluation across all 114 languages was run**; equal quality is not claimed.

## 6. Conversation-only workspace

Migration 78 creates `conversations` and `conversation_messages` with owner-only RLS for authenticated users, no anon grants, and no changes to existing tables. `src/lib/conversations/store.ts` uses only the caller's RLS-scoped Supabase client. `src/app/chat/page.tsx` and `src/components/conversations/ConversationWorkspace.tsx` provide a minimal chat-only UI. A Chat link was added to the dashboard header; the composer and its ◈ 3D button were not otherwise changed.

Greetings produce CHAT, no worker dispatch, no credit reservation, no project row and no generation-provider cost attribution. The messages route returns `generationDispatched: false` and `creditsReserved: false`.

## 7. API and observability changes

New routes: `/api/conversations`, `/api/conversations/[id]`, `/api/conversations/[id]/messages`. All authenticate through the existing `resolveVcaasContext()` and rely on RLS for ownership. Added `conversation.routed` to the existing event allowlist with bounded, sanitized fields (`conversationId`, `action`, `language`, `responseLanguage`, `routingFallback`, retrieval counts). No secrets or message bodies are logged.

## 8. Database

One new forward-only migration: `supabase/migrations/78_conversation_sessions.sql`. **Not applied**; no SQL was executed against any database. Apply order: after 77. Rollback is dropping the two new tables only; no historical migration is touched.

## 9. Files changed

New: `src/lib/intelligence/{languages,contracts,context-engine,action-router,prompts,observability,conversation-service,intent-service}.ts`; `src/lib/conversations/store.ts`; `src/app/chat/page.tsx`; `src/app/api/conversations/**`; `src/components/conversations/ConversationWorkspace.tsx`; `supabase/migrations/78_conversation_sessions.sql`; `tests/intelligence-engine.test.ts`; `tests/conversation-sessions.test.ts`.

Modified: `src/lib/ai/agent.ts` (retrievalContext field and context assembly); `src/lib/mavly/run-agent.ts` (plan computation, metrics event, field pass-through); `src/lib/observability/events.ts` (new event and fields); `src/components/builder/BuilderDashboard.tsx` (one header Chat link only).

## 10. Verification (actual commands and results)

- `npx tsc --noEmit --skipLibCheck`: **passed**, 0 errors after fixing union-narrowing and generated-boolean issues.
- `node --import ./tests/register.mjs --test tests/intelligence-engine.test.ts tests/conversation-sessions.test.ts`: **13 tests, 13 passed, 0 failed**.
- `npm run lint`: **0 errors, 18 warnings**, all in pre-existing files; no warnings in new files.
- `npm run build`: **passed**; `/chat` and all three conversation API routes appear in the route manifest.
- `npm test`: **149 failures in the current tree**. A baseline run with all changes stashed produced the **same 149 normalized failures** (1,516 baseline passes vs 1,529 current passes, the 13 new tests). Normalized failure-name diff against baseline: **no new failures**. These are pre-existing static-assertion failures in unrelated suites (timezone, admin, Railway, provider, Android, 3D Studio and others).

Not run: browser/manual UI verification, live Supabase migration application, live provider calls, multilingual model evaluation, end-to-end token measurement.

## 11. Honest production-readiness assessment

The implementation is code-complete and builds cleanly. It is **not** production-verified: the migration is unapplied, no live auth/RLS or provider path was exercised, and no browser test confirmed the new chat UI. The existing 149 baseline test failures must be triaged by the human developer before merge. No claim of equal multilingual quality across 114 languages is made without evaluation.
