/**
 * ═══ GITHUB APP WEBHOOK RECEIVER ═════════════════════════════════════════════
 *
 * ⚠️ SERVER-ONLY. This module reads `GITHUB_APP_WEBHOOK_SECRET` from
 * `process.env`. Never import it from a client component and never give that
 * variable a `NEXT_PUBLIC_` prefix — the secret would end up in the browser
 * bundle and anyone could forge an installation event.
 *
 * Trust order, the same as the Razorpay receiver:
 *   1. verify HMAC-SHA256 over the EXACT raw body with the server-only secret;
 *   2. only then parse JSON and read the event name;
 *   3. claim the X-GitHub-Delivery id (unique primary key) — a redelivery is a
 *      no-op and can never apply lifecycle state twice;
 *   4. map the installation to Mavly users through the immutable GitHub user
 *      id in `github_connections`, never through webhook-supplied Mavly ids;
 *   5. persist the lifecycle state and mark the receipt processed.
 *
 * ⚠️ NO SECRET, RAW BODY OR TOKEN IS STORED OR LOGGED. Only the event name, the
 * delivery id and a SHA-256 digest of the signed bytes are persisted.
 *
 * ⚠️ `in`-operator narrowing is used on every discriminated union: this project
 * compiles with `strict: false`, so a boolean discriminant does not narrow.
 */

import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

import { createSupabaseWorkerClient } from "@/lib/supabase/worker";
import type { GithubIntegrationConfig } from "./config";
import { listUserInstallations, refreshAccessToken } from "./oauth";
import { isGithubStoreFailure, readTokens, updateConnectionTokens } from "./store";

/** The six lifecycle events this receiver handles. Everything else is ignored. */
export const GITHUB_WEBHOOK_EVENTS = [
  "installation.created",
  "installation.deleted",
  "installation.suspend",
  "installation.unsuspend",
  "installation_repositories.added",
  "installation_repositories.removed",
] as const;

export type GithubWebhookEventName = (typeof GITHUB_WEBHOOK_EVENTS)[number];

const HANDLED_EVENTS = new Set<string>(GITHUB_WEBHOOK_EVENTS);
const WEBHOOK_SECRET_ENV = "GITHUB_APP_WEBHOOK_SECRET";
const DELIVERY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const EVENT_NAME_PATTERN = /^[a-z][a-z0-9._-]{0,79}$/;
const LOGIN_PATTERN = /^[A-Za-z0-9-]{1,200}$/;

export type GithubWebhookResult =
  | { ok: true; status: number; duplicate: boolean; event: GithubWebhookEventName | null }
  | { ok: false; status: number; code: GithubWebhookErrorCode };

export type GithubWebhookErrorCode =
  | "invalid_request"
  | "invalid_signature"
  | "not_configured"
  | "unavailable";

function result(status: number, code: GithubWebhookErrorCode): GithubWebhookResult {
  return { ok: false, status, code };
}

/* ───────────────────────────── Signature ────────────────────────────────── */

/** The server-only secret, read at call time. Never returned or logged. */
export function githubWebhookSecret(env: NodeJS.ProcessEnv = process.env): string {
  const value = env[WEBHOOK_SECRET_ENV];
  return typeof value === "string" ? value.trim() : "";
}

function constantTimeHexEquals(expected: string, actual: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(expected) || !/^[a-f0-9]{64}$/i.test(actual)) return false;
  const left = Buffer.from(expected, "hex");
  const right = Buffer.from(actual, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * Verify `X-Hub-Signature-256: sha256=<hex HMAC>` over the exact raw body.
 *
 * The comparison is constant-time for well-formed signatures. A missing secret
 * fails closed: a deployment without the server-only key cannot accept a
 * webhook, even if the sender guessed a signature.
 */
export function verifyGithubWebhookSignature(
  secret: string,
  rawBody: string,
  signature: string | null | undefined,
): boolean {
  if (!secret || typeof signature !== "string" || !signature.trim()) return false;
  const match = /^sha256=([a-f0-9]{64})$/i.exec(signature.trim());
  if (!match) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  return constantTimeHexEquals(expected, match[1] ?? "");
}

function payloadDigest(rawBody: string): string {
  return createHash("sha256").update(rawBody, "utf8").digest("hex");
}

/* ───────────────────────────── Parsing ──────────────────────────────────── */

function objectOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nested(value: unknown, ...keys: string[]): unknown {
  let current: unknown = value;
  for (const key of keys) {
    const object = objectOf(current);
    if (!object) return undefined;
    current = object[key];
  }
  return current;
}

function safeString(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

function safeId(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export interface GithubInstallationEvent {
  name: GithubWebhookEventName;
  installationId: number;
  targetId: number | null;
  accountLogin: string | null;
  accountType: string | null;
  repositorySelection: "all" | "selected" | null;
  suspended: boolean;
  appClientId: string | null;
  /** Repository ids from installation_repositories events; empty otherwise. */
  repositoryIds: number[];
}

function parseRepositorySelection(value: unknown): "all" | "selected" | null {
  return value === "all" || value === "selected" ? value : null;
}

/**
 * Parse a verified payload into one of the six handled lifecycle events.
 * A malformed payload is rejected as 400; an unhandled event is still recorded
 * as a receipt but changes no state.
 */
export function parseGithubWebhookEvent(
  eventName: string,
  payload: unknown,
): GithubInstallationEvent | null {
  if (!HANDLED_EVENTS.has(eventName)) return null;
  const name = eventName as GithubWebhookEventName;

  const installation = objectOf(nested(payload, "installation"));
  if (!installation) return null;
  const installationId = safeId(installation.id);
  if (installationId === null) return null;

  const account = objectOf(installation.account);
  const login = safeString(account?.login, 200);
  const accountType = safeString(account?.type, 100);
  const targetId = safeId(installation.account_id) ?? safeId(installation.target_id);
  const repositoryIds: number[] = [];
  for (const key of ["repositories_added", "repositories_removed"]) {
    const repositories = nested(payload, key);
    if (!Array.isArray(repositories)) continue;
    for (const item of repositories.slice(0, 1000)) {
      const id = safeId(objectOf(item)?.id);
      if (id !== null && !repositoryIds.includes(id)) repositoryIds.push(id);
    }
  }

  const suspended =
    name === "installation.suspend"
      ? true
      : name === "installation.unsuspend"
        ? false
        : typeof installation.suspended_at === "string" || installation.suspended === true;

  return {
    name,
    installationId,
    targetId,
    accountLogin: login && LOGIN_PATTERN.test(login) ? login : null,
    accountType:
      accountType === "User" || accountType === "Organization" || accountType === "enterprise"
        ? accountType
        : null,
    repositorySelection: parseRepositorySelection(installation.repository_selection),
    suspended,
    appClientId: safeString(installation.client_id, 200),
    repositoryIds,
  };
}

/* ───────────────────────────── Persistence ──────────────────────────────── */

interface InstallationRow {
  installation_id: number;
  target_id: number | null;
  suspended: boolean;
}

function isUniqueViolation(error: { code?: string } | null): boolean {
  return error?.code === "23505";
}

/**
 * Claim a delivery id. Returns `duplicate` when another request already owns
 * it. A failed claim is an error: we must never apply state without a receipt.
 */
async function claimDelivery(
  client: SupabaseClient,
  input: { deliveryId: string; eventName: string; digest: string },
): Promise<
  | { ok: true; duplicate: boolean }
  | { ok: false; code: GithubWebhookErrorCode }
> {
  /**
   * ⚠️ A PLAIN INSERT, NOT `ignoreDuplicates`. An ignore-duplicates upsert
   * answers success whether or not a row was written, so the receiver could not
   * tell a first delivery from a replay. A duplicate-key violation (23505) is
   * the unambiguous "somebody already claimed this delivery" signal.
   */
  const { error } = await client.from("github_webhook_events").insert({
    delivery_id: input.deliveryId,
    event_name: input.eventName,
    payload_sha256: input.digest,
    status: "received",
    processed_at: null,
    received_at: new Date().toISOString(),
  });
  if (error) {
    if (isUniqueViolation(error)) return { ok: true, duplicate: true };
    return { ok: false, code: "unavailable" };
  }
  return { ok: true, duplicate: false };
}

async function finishDelivery(
  client: SupabaseClient,
  deliveryId: string,
  status: "processed" | "ignored" | "failed",
): Promise<boolean> {
  const { error } = await client
    .from("github_webhook_events")
    .update({ status, processed_at: new Date().toISOString() })
    .eq("delivery_id", deliveryId);
  return !error;
}

async function upsertInstallation(
  client: SupabaseClient,
  event: GithubInstallationEvent,
): Promise<boolean> {
  const { error } = await client.from("github_app_installations").upsert(
    {
      installation_id: event.installationId,
      account_login: event.accountLogin,
      account_type: event.accountType,
      target_id: event.targetId,
      suspended: event.suspended,
      repository_selection: event.repositorySelection,
      app_client_id: event.appClientId,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "installation_id" },
  );
  return !error;
}

/**
 * Map an installation to Mavly users through the immutable GitHub user id in
 * `github_connections`. A webhook can never name a Mavly user itself.
 */
async function mapInstallationUsers(
  client: SupabaseClient,
  installation: InstallationRow,
): Promise<string[]> {
  if (installation.target_id === null) return [];

  const { data, error } = await client
    .from("github_connections")
    .select("user_id")
    .eq("github_user_id", installation.target_id);
  if (error || !Array.isArray(data)) return [];

  const userIds: string[] = [];
  for (const row of data) {
    const userId = objectOf(row)?.user_id;
    if (typeof userId === "string" && !userIds.includes(userId)) userIds.push(userId);
  }
  return userIds;
}

async function recordMappings(
  client: SupabaseClient,
  installationId: number,
  userIds: string[],
  mapping: "connection" | "reconciliation",
): Promise<boolean> {
  if (userIds.length === 0) return true;
  const { error } = await client.from("github_installation_users").upsert(
    userIds.map((userId) => ({
      installation_id: installationId,
      user_id: userId,
      mapping,
      updated_at: new Date().toISOString(),
    })),
    { onConflict: "installation_id,user_id" },
  );
  return !error;
}

async function deleteInstallation(
  client: SupabaseClient,
  installationId: number,
): Promise<boolean> {
  const { error } = await client
    .from("github_app_installations")
    .delete()
    .eq("installation_id", installationId);
  if (error) return false;

  /**
   * An installation deletion revokes GitHub access for every project mapped to
   * it. Mark those connections as error so the workspace reports the truth on
   * its next status read. The project's source and files are never touched.
   */
  const { data: mappings, error: mappingError } = await client
    .from("github_installation_users")
    .select("user_id")
    .eq("installation_id", installationId);
  if (mappingError) return false;
  for (const mapping of mappings ?? []) {
    const userId = (mapping as { user_id?: unknown }).user_id;
    if (typeof userId !== "string") continue;
    const { error: updateError } = await client
      .from("github_repository_connections")
      .update({
        sync_status: "error",
        sync_message: "github_installation_removed",
        updated_at: new Date().toISOString(),
      })
      .eq("user_id", userId);
    if (updateError) return false;
  }
  return true;
}

/* ───────────────────────────── Receiver ─────────────────────────────────── */

export interface GithubWebhookInput {
  rawBody: string;
  signature: string | null | undefined;
  deliveryId: string | null | undefined;
  eventName: string | null | undefined;
  /** Injectable for tests; production always uses the server-only client. */
  client?: SupabaseClient | null;
  env?: NodeJS.ProcessEnv;
}

/**
 * Verify, deduplicate and apply one GitHub App webhook delivery.
 *
 * Returns 200 for duplicates and unhandled events, 401 for a bad signature,
 * 400 for a malformed request and 503 when a prerequisite is unavailable.
 */
export async function handleGithubWebhook(
  input: GithubWebhookInput,
): Promise<GithubWebhookResult> {
  const secret = githubWebhookSecret(input.env ?? process.env);
  if (!secret) return result(503, "not_configured");

  if (
    !input.deliveryId ||
    !DELIVERY_ID_PATTERN.test(input.deliveryId) ||
    !input.eventName ||
    !EVENT_NAME_PATTERN.test(input.eventName) ||
    typeof input.rawBody !== "string" ||
    Buffer.byteLength(input.rawBody, "utf8") > 1_000_000
  ) {
    return result(400, "invalid_request");
  }

  if (!verifyGithubWebhookSignature(secret, input.rawBody, input.signature)) {
    return result(401, "invalid_signature");
  }

  let payload: unknown;
  try {
    payload = JSON.parse(input.rawBody);
  } catch {
    return result(400, "invalid_request");
  }

  const client = input.client ?? createSupabaseWorkerClient();
  if (!client) return result(503, "unavailable");

  const claimed = await claimDelivery(client, {
    deliveryId: input.deliveryId,
    eventName: input.eventName,
    digest: payloadDigest(input.rawBody),
  });
  if ("code" in claimed) return result(503, claimed.code);
  if (claimed.duplicate) {
    return { ok: true, status: 200, duplicate: true, event: null };
  }

  const event = parseGithubWebhookEvent(input.eventName, payload);
  if (!event) {
    await finishDelivery(client, input.deliveryId, "ignored");
    return { ok: true, status: 200, duplicate: false, event: null };
  }

  let applied: boolean;
  if (event.name === "installation.deleted") {
    applied = await deleteInstallation(client, event.installationId);
  } else {
    applied = await upsertInstallation(client, event);
    if (applied) {
      const row: InstallationRow = {
        installation_id: event.installationId,
        target_id: event.targetId,
        suspended: event.suspended,
      };
      const userIds = await mapInstallationUsers(client, row);
      applied = await recordMappings(client, event.installationId, userIds, "connection");
    }
  }

  if (!applied) {
    await finishDelivery(client, input.deliveryId, "failed");
    return result(500, "unavailable");
  }

  await finishDelivery(client, input.deliveryId, "processed");
  return { ok: true, status: 200, duplicate: false, event: event.name };
}

/* ─────────────────────── Missed-webhook reconciliation ──────────────────── */

export type GithubReconcileResult =
  | { ok: true; installations: number; users: number }
  | { ok: false; code: "store_unavailable" | "github_unavailable" | "migration_required" };

/**
 * Refresh one user's installation rows from the authenticated GitHub API.
 *
 * This is the missed-webhook path: a user who reconnects after a delivery was
 * lost still gets the truth from `listUserInstallations`. It never invents a
 * user or an installation — only what GitHub reports for that user's own token.
 */
export async function reconcileUserInstallations(
  userId: string,
  config: GithubIntegrationConfig,
): Promise<GithubReconcileResult> {
  const client = createSupabaseWorkerClient();
  if (!client) return { ok: false, code: "store_unavailable" };

  const stored = await readTokens(userId, config);
  if (isGithubStoreFailure(stored)) return { ok: false, code: "store_unavailable" };

  let accessToken = stored.data.accessToken;
  const expiresAt = stored.data.expiresAt;
  if (expiresAt && Date.parse(expiresAt) <= Date.now() + 60_000) {
    if (!stored.data.refreshToken) return { ok: false, code: "github_unavailable" };
    const refreshed = await refreshAccessToken(config, stored.data.refreshToken);
    if ("code" in refreshed) return { ok: false, code: "github_unavailable" };
    const saved = await updateConnectionTokens(userId, refreshed.data, config);
    if (isGithubStoreFailure(saved)) return { ok: false, code: "store_unavailable" };
    accessToken = refreshed.data.accessToken;
  }

  const listed = await listUserInstallations(accessToken);
  if ("code" in listed) return { ok: false, code: "github_unavailable" };

  let users = 0;
  for (const installation of listed.data) {
    const { error } = await client.from("github_app_installations").upsert(
      {
        installation_id: installation.id,
        account_login: installation.targetLogin,
        account_type: installation.targetType,
        target_id: installation.targetId,
        suspended: installation.suspended,
        repository_selection: installation.repositorySelection,
        app_client_id: installation.clientId,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "installation_id" },
    );
    if (error) return { ok: false, code: "migration_required" };

    const { error: mappingError } = await client.from("github_installation_users").upsert(
      {
        installation_id: installation.id,
        user_id: userId,
        mapping: "reconciliation",
        updated_at: new Date().toISOString(),
      },
      { onConflict: "installation_id,user_id" },
    );
    if (mappingError) return { ok: false, code: "migration_required" };
    users += 1;
  }

  return { ok: true, installations: listed.data.length, users };
}

/**
 * Bounded reconciliation pass over connected Mavly users. Called by the
 * Railway worker tick so missed webhooks recover without a browser session.
 * It never creates installations and never touches a repository connection.
 */
export async function reconcileGithubInstallationsBatch(input: {
  config: GithubIntegrationConfig;
  limit?: number;
  client?: SupabaseClient;
}): Promise<{
  ok: boolean;
  users: number;
  installations: number;
  failed: number;
  code?: "store_unavailable" | "migration_required";
}> {
  const client = input.client ?? createSupabaseWorkerClient();
  if (!client) return { ok: false, users: 0, installations: 0, failed: 0, code: "store_unavailable" };
  const limit = Math.min(50, Math.max(1, input.limit ?? 10));

  const { data, error } = await client
    .from("github_connections")
    .select("user_id")
    .order("updated_at", { ascending: false })
    .limit(limit);
  if (error) return { ok: false, users: 0, installations: 0, failed: 0, code: "migration_required" };

  let users = 0;
  let installations = 0;
  let failed = 0;
  for (const row of data ?? []) {
    const userId = (row as { user_id?: unknown }).user_id;
    if (typeof userId !== "string") continue;
    const result = await reconcileUserInstallations(userId, input.config);
    if ("code" in result) {
      failed += 1;
      continue;
    }
    users += 1;
    installations += result.installations;
  }
  return { ok: true, users, installations, failed };
}
