import {
  E2B_API_KEY_ENV,
  RUNTIME_TEMPLATE_ENV,
  isValidRuntimeTemplate,
  type RuntimeEnvironment,
} from "./config";

const CONNECTED_MARKER = "MAVLY_E2B_CONNECTED";
const SANDBOX_TIMEOUT_MS = 60_000;
const COMMAND_TIMEOUT_MS = 15_000;

export type E2bConnectionCheckResult =
  | {
      ok: true;
      template: string;
      sandboxCreated: true;
      commandExecuted: true;
      outputVerified: true;
      cleanupAttempted: true;
      cleanupSucceeded: true;
    }
  | {
      ok: false;
      code: string;
      message: string;
      template: string | null;
      sandboxCreated: boolean;
      commandExecuted: boolean;
      outputVerified: boolean;
      cleanupAttempted: boolean;
      cleanupSucceeded: boolean | null;
    };

function failure(
  code: string,
  message: string,
  template: string | null,
): E2bConnectionCheckResult {
  return {
    ok: false,
    code,
    message,
    template,
    sandboxCreated: false,
    commandExecuted: false,
    outputVerified: false,
    cleanupAttempted: false,
    cleanupSucceeded: null,
  };
}

export async function runE2bConnectionCheck(
  env: RuntimeEnvironment = process.env,
): Promise<E2bConnectionCheckResult> {
  const apiKey = env[E2B_API_KEY_ENV]?.trim() ?? "";
  const configuredTemplate = env[RUNTIME_TEMPLATE_ENV]?.trim() ?? "";
  const template = isValidRuntimeTemplate(configuredTemplate) ? configuredTemplate : null;

  if (!apiKey) {
    return failure(
      "E2B_API_KEY_MISSING",
      "Set the server-only E2B_API_KEY in the deployment environment.",
      template,
    );
  }
  if (!configuredTemplate) {
    return failure(
      "E2B_TEMPLATE_MISSING",
      "Set MAVLY_RUNTIME_SANDBOX_TEMPLATE to the E2B template name or ID to use.",
      null,
    );
  }
  if (!template) {
    return failure(
      "E2B_TEMPLATE_INVALID",
      "MAVLY_RUNTIME_SANDBOX_TEMPLATE must be a valid E2B template name or ID.",
      null,
    );
  }

  const providerModule = await import("./e2b-provider").catch(() => null);
  if (!providerModule) {
    return failure(
      "E2B_SDK_UNAVAILABLE",
      "The E2B SDK could not be loaded by this server deployment.",
      template,
    );
  }

  const provider = providerModule.createE2bRuntimeProvider({ apiKey, template });
  let sandboxId: string | null = null;
  let commandExecuted = false;
  let outputVerified = false;
  let cleanupAttempted = false;
  let cleanupSucceeded: boolean | null = null;
  let error: { code: string; message: string } | null = null;

  try {
    const smokeKey = `mavly-connection-check-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const smokeMetadata = {
      mavly: "connection-check",
      purpose: "smoke-test",
      "mavly-create-key": smokeKey,
    };
    const created = await provider.create({
      template,
      timeoutMs: SANDBOX_TIMEOUT_MS,
      metadata: smokeMetadata,
      idempotencyKey: smokeKey,
      adoptionMetadata: smokeMetadata,
      createTimeoutMs: 120_000,
    });

    if (!created.ok) {
      error = {
        code: `E2B_${created.error.code.toUpperCase()}`,
        message:
          created.error.code === "invalid_input"
            ? "E2B rejected the configured template or sandbox options; confirm the template exists and is available to this account."
            : created.error.message,
      };
    } else {
      sandboxId = created.value.sandboxId;
      const command = await provider.run(sandboxId, {
        command: "echo",
        args: [CONNECTED_MARKER],
        cwd: "/",
        timeoutMs: COMMAND_TIMEOUT_MS,
      });

      if (!command.ok) {
        error = { code: `E2B_${command.error.code.toUpperCase()}`, message: command.error.message };
      } else {
        commandExecuted = true;
        outputVerified =
          command.value.exitCode === 0 && command.value.stdout.trim() === CONNECTED_MARKER;
        if (!outputVerified) {
          error = {
            code: "E2B_OUTPUT_MISMATCH",
            message: "The sandbox command ran, but its output did not match the expected marker.",
          };
        }
      }
    }
  } catch {
    error = {
      code: "E2B_CHECK_FAILED",
      message: "The E2B connection check could not be completed.",
    };
  } finally {
    if (sandboxId) {
      cleanupAttempted = true;
      try {
        const cleanup = await provider.destroy(sandboxId);
        cleanupSucceeded = cleanup.ok;
        if (!cleanup.ok) {
          error = {
            code: "E2B_CLEANUP_FAILED",
            message: "The sandbox was created but E2B did not confirm its termination.",
          };
        }
      } catch {
        cleanupSucceeded = false;
        error = {
          code: "E2B_CLEANUP_FAILED",
          message: "The sandbox was created but could not be confirmed terminated.",
        };
      }
    }
  }

  if (error || !sandboxId || !commandExecuted || !outputVerified || !cleanupSucceeded) {
    return {
      ok: false,
      code: error?.code ?? "E2B_CHECK_FAILED",
      message: error?.message ?? "The E2B connection check did not complete successfully.",
      template,
      sandboxCreated: sandboxId !== null,
      commandExecuted,
      outputVerified,
      cleanupAttempted,
      cleanupSucceeded,
    };
  }

  return {
    ok: true,
    template,
    sandboxCreated: true,
    commandExecuted: true,
    outputVerified: true,
    cleanupAttempted: true,
    cleanupSucceeded: true,
  };
}
