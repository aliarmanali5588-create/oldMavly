# Retired runbook — specialist orchestration

> **Retired:** do not use this document to enable `MAVLY_MULTI_AGENT_*` execution.
> New runs use the single engineering model. The specialist worker, role prompts,
> role-model routing and orchestration feature flags have been removed.

Migration 29 is retained because it also owns the deployment-proposal tables and
approval RPCs. Existing workflow/task/event rows remain historical and are not
recreated for new runs. The workspace may display those earlier rows as history.

## Historical workflow reconciliation

The durable `project_runs` row is authoritative. Migration
`66_workflow_lifecycle_reconciliation.sql` adds an owner-checked, transactional
reconciliation RPC and a bounded service-role worker sweep. A workflow becomes
terminal only after its run is durably completed, failed/interrupted, or cancelled.
Retrying runs remain nonterminal; a duplicate result is idempotent, and an existing
conflicting terminal history row is preserved and reported rather than overwritten.
The worker sweep retries missed history writes, including terminal dead letters
created by lease recovery. The existing owner-cancel RPC now refuses to cancel a
workflow until its associated run is durably cancelled.

Apply migration 66 after migrations 29 and 16 before deploying the reconciliation
code. Do not edit or re-run migration 29. No migration or worker operation has been
applied or exercised against production as part of this repair.

Migration 66 is forward-only operationally: it replaces the owner-cancel RPC so it
refuses to close history before the run is durably cancelled. Coordinate its application
with the matching application rollout; an older application that still calls that RPC
directly will receive a conflict rather than cancelling an active run. If application
rollback is needed, leave migration 66 installed and restore the matching cancellation
flow—do not restore the unsafe RPC behavior.

## Deployment approvals remain active

The deployment approval chain is separate from specialist orchestration. The
server derives the target, snapshot and source hash, requires owner approval when
`MAVLY_DEPLOYMENT_APPROVAL_REQUIRED` is enabled (or the project is in the legacy
`MAVLY_MULTI_AGENT_PROJECTS` approval cohort), then atomically consumes the
single-use approval before provider mutation. Proposals can be managed in the
workspace's **Deployment approvals & history** panel.

Do not apply, edit or re-run migration 29 as part of this retirement. For its
schema and ownership contract, see
[`../architecture/phase-10-multi-agent-orchestration.md`](../architecture/phase-10-multi-agent-orchestration.md),
which is retained as historical design documentation.
