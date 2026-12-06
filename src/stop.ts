/**
 * The run-wide stop request: set by the first SIGINT/SIGTERM/SIGHUP (installProcessHandlers in logger.ts) or by a
 * confirmed network outage (netwatch.ts, reason 'network').
 * Running sites are aborted, and whatever finishes after it is not stored: a site cut short by Ctrl+C
 * would otherwise be saved as finished (its browser phase is killed with the browser) and never redone.
 * The list stays interrupted, so the next run scrapes those sites again, reusing the pages already fetched.
 */
let ctl = new AbortController();
let reason: string | null = null;
let discarded = 0;

export function stopSignal(): AbortSignal {
  return ctl.signal;
}

export function isStopping(): boolean {
  return ctl.signal.aborted;
}

/** Why the run is stopping: the signal name, 'network', or null while it isn't. */
export function stopReason(): string | null {
  return reason;
}

export function requestStop(why = 'stop requested'): void {
  if (!ctl.signal.aborted) {
    reason = why;
    ctl.abort(new Error(why));
  }
}

/** A site that was running when the stop came and so was not stored (counted for the closing message). */
export function noteDiscarded(): void {
  discarded++;
}

export function discardedCount(): number {
  return discarded;
}

/** Tests only: a fresh, unset stop request. */
export function resetStop(): void {
  ctl = new AbortController();
  reason = null;
  discarded = 0;
}
