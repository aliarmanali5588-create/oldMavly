export type CustomerWorkerLifecycleState =
  | "requested"
  | "created"
  | "healthy"
  | "updating"
  | "degraded"
  | "stopped"
  | "failed"
  | "deleted";

export interface CustomerWorkerDefinition {
  projectId: string;
  workerName: string;
  image: string;
  command: string[];
  environment: Record<string, string>;
  region: string;
  replicas: number;
}

export function buildCustomerWorkerDefinition(input: {
  projectId: string;
  workerName: string;
  image: string;
  command: string[];
  environment?: Record<string, string>;
  region?: string;
  replicas?: number;
}): CustomerWorkerDefinition {
  const workerName = (input.workerName ?? `worker-${input.projectId}`).trim();
  if (!workerName || !/^[a-z0-9-]{3,63}$/i.test(workerName)) {
    throw new Error("The worker name must be a lowercase DNS-safe name.");
  }
  if (!/^[a-z0-9.-]+\/[a-z0-9._-]+:[a-z0-9._-]+$/i.test(input.image)) {
    throw new Error("The worker image must be a valid container image reference.");
  }
  if (!Array.isArray(input.command) || input.command.length === 0) {
    throw new Error("A worker command is required.");
  }
  if ((input.replicas ?? 1) < 1 || (input.replicas ?? 1) > 8) {
    throw new Error("Worker replica count must stay within 1..8.");
  }

  return {
    projectId: input.projectId,
    workerName,
    image: input.image,
    command: input.command.map((entry) => entry.trim()).filter(Boolean),
    environment: {
      ...input.environment,
      PROJECT_ID: input.projectId,
      NODE_ENV: "production",
    },
    region: (input.region ?? "us-east-1").trim(),
    replicas: input.replicas ?? 1,
  };
}

export function isValidWorkerTransition(
  from: CustomerWorkerLifecycleState,
  to: CustomerWorkerLifecycleState,
): boolean {
  const allowed: Record<CustomerWorkerLifecycleState, CustomerWorkerLifecycleState[]> = {
    requested: ["created", "failed"],
    created: ["healthy", "degraded", "failed"],
    healthy: ["updating", "degraded", "stopped", "failed"],
    updating: ["healthy", "degraded", "failed"],
    degraded: ["healthy", "updating", "stopped", "failed"],
    stopped: ["created", "healthy", "failed"],
    failed: ["created", "requested", "deleted"],
    deleted: [],
  };

  return allowed[from]?.includes(to) ?? false;
}

export function approveCustomerWorkerHealthCheck(input: {
  state: CustomerWorkerLifecycleState;
  ready: boolean;
  lastExitCode?: number | null;
}): boolean {
  if (input.state === "failed") return false;
  if (input.state === "deleted") return false;
  if (!input.ready) return false;
  return (input.lastExitCode ?? 0) === 0 || input.lastExitCode === null;
}
