-- ═══════════════════════════════════════════════════════════════════════════
-- 88_remove_persisted_agent_rules.sql — remove the legacy rules project file
-- ═══════════════════════════════════════════════════════════════════════════
--
-- Apply after 87 (and after 03, which creates `project_files`). No schema change:
-- `project_files` keeps its `(project_id, path)` primary key, its ownership RLS
-- policies and every existing grant. Only the exact legacy row is removed.
--
-- Mavly now supplies its authoritative generation policy from the server
-- (`src/lib/project-rules/internal-policy.ts`). There is no longer any project
-- file for the agent to read as rules. The persisted work log
-- `.mavly/.agentwork.md`, the starter marker `.mavly/.starter.json`, snapshots,
-- source ZIP exports and every other project file are untouched.
--
-- IDEMPOTENT: a second application deletes zero rows.
-- SAFE MATCHING: equality on the exact path only — no LIKE, prefix, suffix,
-- fragment or case-insensitive matching, so no unrelated file can be removed.
--
-- ROLLBACK: there is no data backfill here. The removed content was deterministic
-- and server-authored; rolling back the application version restores the old
-- seeding path, which recreates the file for a project the next time it is
-- created or run. No user-provided content is destroyed by this migration.
--
-- This migration must not be applied to production by an agent.

delete from public.project_files
where path = '.mavly/.agentrules.md';
