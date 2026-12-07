/**
 * ═══ GENERATION ENGINE — SERVER-ONLY BARREL ═════════════════════════════════
 *
 * The independent engine boundary: contract, configuration, eligibility,
 * framework resolution, dispatch, client, runner, checkpoint and telemetry.
 * Nothing here is imported by a browser component.
 *
 * ⚠️ THE PLATFORM PATH REMAINS THE DEFAULT. `src/lib/mavly/run-agent.ts` calls
 * `decideEngineDispatch` and keeps the existing pipeline unless the engine is
 * fully configured and the run is eligible. Nothing is enabled by this module
 * alone.
 */

export {
  ENGINE_CONTRACT_VERSION,
  ENGINE_FAILURE_CLASSES,
  ENGINE_FRAMEWORKS,
  buildEngineRequest,
  engineOutcomeIsSuccess,
  failureClassToStage,
  parseEngineResult,
  type EngineCheckStatus,
  type EngineCheckV1,
  type EngineFailureClass,
  type EngineFailureV1,
  type EngineFileV1,
  type EngineFramework,
  type EngineIneligibleReason,
  type EngineLimits,
  type EngineRequestV1,
  type EngineResultV1,
  type EngineStatus,
  type EngineSuccessVerdict,
  type EngineTimingV1,
  type EngineUsageV1,
  type EngineVerificationV1,
} from "./contract";

export {
  ENGINE_MAX_FILE_BYTES,
  ENGINE_MAX_FILES,
  ENGINE_MAX_PROVIDER_ATTEMPTS,
  ENGINE_MAX_TOTAL_BYTES,
  ENGINE_MAX_WALL_CLOCK_MS,
  ENGINE_OPTOUT_ENV,
  engineConfig,
  engineConfigView,
  engineProjectPolicy,
  isProjectInEngineCohort,
  parseEngineConfig,
  type EngineConfig,
  type EngineConfigProblem,
  type EngineProjectPolicy,
} from "./config";

export {
  evaluateEngineEligibility,
  type EngineEligibility,
  type EngineEligibilityInput,
} from "./eligibility";

export {
  decideEngineDispatch,
  dispatchUsesEngine,
  type EngineDispatch,
} from "./dispatch";

export {
  cancelEngineRun,
  getEngineRun,
  isValidEngineRunId,
  submitEngineRun,
  waitForEngineRun,
  type EngineClientErrorCode,
  type EngineClientResult,
  type EngineStartView,
  type EngineStatusView,
} from "./client";

export {
  engineCheckpointManifest,
  engineIdempotencyKey,
  readEngineCheckpoint,
  type EngineRunCheckpoint,
} from "./checkpoint";

export { runEngineRun, type EngineRunOutcome, type RunEngineInput } from "./runner";

export { resolveEngineFramework, type FrameworkSourceFile } from "./framework";

export {
  ENGINE_STAGES,
  recordEngineStage,
  startEngineStage,
  type EngineStage,
  type EngineTelemetryFields,
} from "./telemetry";
