/** Monotonic local timeline for all recording parts in one conversation. */
export class RecordingClock {
  private accumulated = 0;
  private since: number | null = null;

  start(now = performance.now()): void {
    // The second input can become ready later than the microphone.
    this.since ??= now;
  }

  elapsed(now = performance.now()): number {
    return Math.round(this.accumulated + (this.since === null ? 0 : Math.max(0, now - this.since)));
  }

  freeze(now = performance.now()): void {
    this.accumulated = this.elapsed(now);
    this.since = null;
  }
}

type RecordingSource = { stop: (stopped: () => Promise<void>) => Promise<void> };

/**
 * Settle as soon as both inputs are off. Await the final WebM writes and all
 * recognition events before permitting the next part to reuse the session ID.
 */
export async function drainRecordingSegment(
  source: RecordingSource | null,
  settle: () => Promise<boolean>,
  stopRecognition: () => Promise<void>,
  onRecognitionFailure: (failure: unknown) => void,
  pending: Set<Promise<void>>,
) {
  let settlement: Promise<void> | undefined;
  let confirmed = false;
  let recordingError: unknown;
  let settlementError: unknown;
  const endMetering = () => settlement ??= settle()
    .then(result => { confirmed = result; })
    .catch(error => { settlementError = error; });
  try { await source?.stop(endMetering); }
  catch (error) { recordingError = error; }
  // A failed startup can leave a stopped recorder that skips its callback.
  await endMetering();
  try { await stopRecognition(); }
  catch (error) { onRecognitionFailure(error); }
  while (pending.size) {
    const batch = Array.from(pending);
    await Promise.allSettled(batch);
    for (const job of batch) pending.delete(job);
  }
  return { confirmed, recordingError, settlementError };
}
