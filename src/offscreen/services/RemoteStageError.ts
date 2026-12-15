/**
 * Stage-tagged error for remote failures that must never be recovered as another stage's fallback.
 *
 * OCR, bubble, and inpaint errors can surface through the same call stack because balloon ownership
 * runs inside the OCR stage. Wrapping a fail-loud bubble failure keeps the stage identity and the
 * original cause intact, so the OCR fallback policy cannot mistake it for a remote OCR failure.
 */

/** Vision stages that can raise a stage-tagged fail-loud error. */
export type RemoteVisionStage = 'ocr' | 'bubble' | 'inpaint';

/**
 * Remote stage failure that must abort the page instead of triggering another stage's fallback.
 *
 * The original error is preserved as `cause` and its message is reused so callers do not need to
 * unwrap the error to show a useful failure reason.
 */
export class RemoteStageFailLoudError extends Error {
  /** Stage whose failure must stay fail-loud. */
  readonly stage: RemoteVisionStage;

  /** Server nickname that failed, when the caller could resolve it. */
  readonly serverName?: string;

  /**
   * Wraps one fail-loud remote stage failure.
   *
   * @param stage - Stage that failed and whose fallback policy forbids local recovery.
   * @param cause - Original thrown value, preserved for diagnosis and reporting.
   * @param serverName - Optional server nickname the failure belongs to.
   */
  constructor(stage: RemoteVisionStage, cause: unknown, serverName?: string) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'RemoteStageFailLoudError';
    this.stage = stage;
    this.serverName = serverName;
  }
}

/**
 * Narrows an unknown thrown value to a {@link RemoteStageFailLoudError}.
 *
 * @param error - Value caught from a pipeline stage.
 * @returns True when the value is a stage-tagged fail-loud error.
 */
export function isRemoteStageFailLoudError(
  error: unknown,
): error is RemoteStageFailLoudError {
  return error instanceof RemoteStageFailLoudError;
}
