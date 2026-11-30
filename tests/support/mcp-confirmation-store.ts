/**
 * An in-memory confirmation store that mirrors migration 98's RPC decision rules.
 *
 * ⚠️ THIS MIRRORS THE SQL ON PURPOSE. If the store's rules and these diverge, one of
 * them is wrong, and the SQL is the one that ships. The rules encoded here are the
 * ones the migration enforces: owner scope, project/tool/hash match, approved-only,
 * unexpired, unconsumed, denied-is-final.
 *
 * Shared by the confirmation suites so there is exactly one fake to keep honest.
 */

import crypto from "node:crypto";

import type { ConfirmationRow } from "../../src/lib/orchestration/mcp-confirmation-store.ts";

export interface FakeConfirmationStore {
  rows: Map<string, ConfirmationRow>;
  requests: number;
  consumes: number;
  /** Force the next call to fail with this code. */
  failNext: string | null;
}

export function fakeStore(): FakeConfirmationStore {
  return { rows: new Map(), requests: 0, consumes: 0, failNext: null };
}

/** The actor every fake request is recorded as. */
export const FAKE_ACTOR_ID = "11111111-1111-4111-8111-111111111111";

export function storeClient(store: FakeConfirmationStore, nowMs: () => number) {
  return {
    rpc: async (name: string, params: Record<string, unknown>) => {
      if (store.failNext) {
        const code = store.failNext;
        store.failNext = null;
        return { data: null, error: { code, message: "forced" } };
      }

      if (name === "request_mcp_tool_confirmation") {
        store.requests += 1;
        const id = crypto.randomUUID();
        const row: ConfirmationRow = {
          id,
          project_id: String(params.p_project_id),
          user_id: FAKE_ACTOR_ID,
          tool_name: String(params.p_tool_name),
          arguments_hash: String(params.p_arguments_hash),
          scope: params.p_scope as ConfirmationRow["scope"],
          environment: params.p_environment as ConfirmationRow["environment"],
          impact: (params.p_impact as Record<string, unknown>) ?? {},
          status: "pending",
          requested_by: FAKE_ACTOR_ID,
          decided_by: null,
          decided_at: null,
          consumed_at: null,
          expires_at: String(params.p_expires_at),
          created_at: new Date(nowMs()).toISOString(),
        };
        store.rows.set(id, row);
        return { data: { ok: true, confirmation: row }, error: null };
      }

      if (name === "decide_mcp_tool_confirmation") {
        const row = store.rows.get(String(params.p_confirmation_id));
        if (!row) {
          return { data: { ok: false, code: "not_found", error: "No such confirmation." }, error: null };
        }
        if (row.status === "consumed") {
          return { data: { ok: false, code: "consumed", error: "Already used." }, error: null };
        }
        if (row.status === "denied") {
          return { data: { ok: false, code: "denied", error: "Was denied." }, error: null };
        }
        if (Date.parse(row.expires_at) <= nowMs()) {
          row.status = "expired";
          return { data: { ok: false, code: "expired", error: "Expired." }, error: null };
        }
        if (row.status === "approved" && row.decided_at) {
          if (params.p_approve === true) return { data: { ok: true, confirmation: row }, error: null };
          return {
            data: { ok: false, code: "validation", error: "Already approved." },
            error: null,
          };
        }
        row.status = params.p_approve === true ? "approved" : "denied";
        row.decided_by = FAKE_ACTOR_ID;
        row.decided_at = new Date(nowMs()).toISOString();
        return { data: { ok: true, confirmation: row }, error: null };
      }

      if (name === "consume_mcp_tool_confirmation") {
        store.consumes += 1;
        const row = store.rows.get(String(params.p_confirmation_id));
        if (!row) {
          return { data: { ok: false, code: "not_found", error: "No such confirmation." }, error: null };
        }
        if (row.project_id !== params.p_project_id) {
          return { data: { ok: false, code: "mismatch", error: "Different project." }, error: null };
        }
        if (row.tool_name !== params.p_tool_name) {
          return { data: { ok: false, code: "mismatch", error: "Different tool." }, error: null };
        }
        if (row.arguments_hash !== params.p_arguments_hash) {
          return { data: { ok: false, code: "mismatch", error: "Arguments changed." }, error: null };
        }
        if (row.status === "denied") {
          return { data: { ok: false, code: "denied", error: "Was denied." }, error: null };
        }
        if (row.consumed_at || row.status === "consumed") {
          return { data: { ok: false, code: "consumed", error: "Already used." }, error: null };
        }
        if (row.status !== "approved" || !row.decided_at) {
          return {
            data: { ok: false, code: "validation", error: "Not approved." },
            error: null,
          };
        }
        if (Date.parse(row.expires_at) <= nowMs()) {
          row.status = "expired";
          return { data: { ok: false, code: "expired", error: "Expired." }, error: null };
        }
        row.status = "consumed";
        row.consumed_at = new Date(nowMs()).toISOString();
        return {
          data: { ok: true, consumedAt: row.consumed_at, scope: row.scope, environment: row.environment },
          error: null,
        };
      }

      return { data: null, error: { code: "PGRST202", message: "unknown rpc" } };
    },
  } as never;
}

/** The shape `approve`/`deny` need, without the SupabaseClient surface. */
interface RpcCaller {
  rpc(name: string, params: Record<string, unknown>): Promise<unknown>;
}

function caller(store: FakeConfirmationStore, nowMs: () => number): RpcCaller {
  return storeClient(store, nowMs) as unknown as RpcCaller;
}

/** Approve a pending confirmation as the owner. */
export async function approve(store: FakeConfirmationStore, id: string, nowMs = Date.now) {
  return caller(store, nowMs).rpc("decide_mcp_tool_confirmation", {
    p_confirmation_id: id,
    p_approve: true,
  });
}

/** Deny a pending confirmation as the owner. */
export async function deny(store: FakeConfirmationStore, id: string, nowMs = Date.now) {
  return caller(store, nowMs).rpc("decide_mcp_tool_confirmation", {
    p_confirmation_id: id,
    p_approve: false,
  });
}
