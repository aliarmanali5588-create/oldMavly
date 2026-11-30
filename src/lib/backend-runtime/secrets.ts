/**
 * ═══ RUNTIME SECRET ENCRYPTION ══════════════════════════════════════════════
 *
 * Runtime environment values and webhook signing secrets reuse Mavly's
 * project-secret AES-256-GCM primitive and the same server-only
 * `MAVLY_PROJECT_SECRETS_ENCRYPTION_KEY`. The associated data binds each value
 * to its owner, project and a stable logical row id:
 *
 *   env:     `env:<projectId>:<KEY>`
 *   webhook: `webhook:<projectId>:<webhookId>`
 *
 * A ciphertext copied to another account, project or key fails authentication.
 * No value or ciphertext is ever returned by a list API or written to a log.
 */

import { projectSecretsCryptoConfig } from "@/lib/project-secrets/config";
import {
  decryptProjectSecretValue,
  encryptProjectSecretValue,
} from "@/lib/project-secrets/crypto";
import { BackendRuntimeError } from "./errors";

function encryptionKey(): Buffer {
  const config = projectSecretsCryptoConfig();
  if (config.ok === false) {
    throw new BackendRuntimeError(
      "RUNTIME_ENCRYPTION_NOT_CONFIGURED",
      "Runtime secret storage is not configured. Add MAVLY_PROJECT_SECRETS_ENCRYPTION_KEY on the server.",
      503,
    );
  }
  return config.config.encryptionKey;
}

export function runtimeEnvSecretId(projectId: string, key: string): string {
  return `env:${projectId}:${key}`;
}

export function runtimeWebhookSecretId(projectId: string, webhookId: string): string {
  return `webhook:${projectId}:${webhookId}`;
}

export function encryptRuntimeValue(input: {
  userId: string;
  projectId: string;
  secretId: string;
  value: string;
}): string {
  return encryptProjectSecretValue(encryptionKey(), input.value, {
    userId: input.userId,
    projectId: input.projectId,
    secretId: input.secretId,
  });
}

export function decryptRuntimeValue(input: {
  userId: string;
  projectId: string;
  secretId: string;
  ciphertext: string;
}): string | null {
  return decryptProjectSecretValue(encryptionKey(), input.ciphertext, {
    userId: input.userId,
    projectId: input.projectId,
    secretId: input.secretId,
  });
}
