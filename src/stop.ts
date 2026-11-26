/**
 * The run-wide stop request: set by the first SIGINT/SIGTERM (installProcessHandlers in logger.ts).
 * Running sites are aborted, and whatever finishes after it is not stored: a site cut short by Ctrl+C
 * would otherwise be saved as finished (its browser phase is killed with the browser) and never redone.
 * The list stays interrupted, so the next run scrapes those sites again, reusing the pages already fetched.
 */
let ctl = new AbortController();

export function stopSignal(): AbortSignal {
  return ctl.signal;
}

export function isStopping(): boolean {
  return ctl.signal.aborted;
}

export function requestStop(reason = 'stop requested'): void {
  if (!ctl.signal.aborted) ctl.abort(new Error(reason));
}

/** Tests only: a fresh, unset stop request. */
export function resetStop(): void {
  ctl = new AbortController();
}
