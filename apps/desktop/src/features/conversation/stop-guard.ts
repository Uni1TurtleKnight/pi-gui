/**
 * After a send the primary button turns into Stop under the pointer, so the second click of a
 * double click would stop the run it just started. Stop clicks this soon after starting a run in
 * the same thread are ignored.
 */
export const STOP_AFTER_RUN_START_GUARD_MS = 400;

export interface RunStartMark {
  readonly sessionId: string;
  readonly at: number;
}

export function isStopTooSoonAfterRunStart(
  lastRunStart: RunStartMark | undefined,
  sessionId: string,
  now: number,
): boolean {
  return (
    lastRunStart?.sessionId === sessionId && now - lastRunStart.at < STOP_AFTER_RUN_START_GUARD_MS
  );
}
