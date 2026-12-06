/**
 * ═══ GENERATION ENGINE — SERVER-ONLY BARREL ═════════════════════════════════
 *
 * The independent engine boundary: contract, configuration, eligibility,
 * client and telemetry. Nothing here is imported by a browser component, the
 * generation worker's production path, or the existing provider adapter.
 *
 * ⚠️ THE PLATFORM PATH IS UNCHANGED. Until the engine is verified end to end
 * and an operator widens the cohort, `evaluateEngineEligibility` refuses every
 * project and `src/lib/mavly/run-agent.ts` keeps doing exactly what it does.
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
  engineConfig,
  engineConfigView,
  isProjectInEngineCohort,
  parseEngineConfig,
  type EngineConfig,
  type EngineConfigProblem,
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
  ENGINE_STAGES,
  recordEngineStage,
  startEngineStage,
  type EngineStage,
  type EngineTelemetryFields,
} from "./telemetry";
