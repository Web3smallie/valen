/**
 * Per-wallet submission serializer for agent broadcasts (Arc + Concordium).
 *
 * Concurrent submissions from one wallet must never share a nonce. This
 * coordinator chains submissions per wallet key through a promise mutex;
 * each submission reads a FRESH nonce inside the lock, so a failed
 * submission can never poison the next one and retries always re-read.
 * Failures propagate to the caller and release the lock — nothing is
 * ever retried implicitly with the same nonce (which could duplicate or
 * collide on-chain). Queues are independent per key, so Arc and
 * Concordium submissions proceed in parallel.
 *
 * Pure coordination logic: fully unit-testable with injected fakes.
 */
export class SubmissionQueue {
  private readonly tails = new Map<string, Promise<unknown>>();

  /**
   * Run `task` exclusively for `key`, awaiting all earlier holders.
   * A predecessor's failure never blocks the queue.
   */
  async runSerialized<T>(key: string, task: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.then(() => mine);
    this.tails.set(key, next);
    // Await the predecessor but never inherit its failure.
    await prev.then(
      () => undefined,
      () => undefined
    );
    try {
      return await task();
    } finally {
      release();
      // Drop the entry only if nobody chained after us.
      if (this.tails.get(key) === next) {
        this.tails.delete(key);
      }
    }
  }

  /** Visible for tests: how many wallet queues currently hold waiters. */
  pendingQueueCount(): number {
    return this.tails.size;
  }
}

/** Process-wide queues shared by every agent submission path. */
export const borrowerQueues = new SubmissionQueue();

/**
 * Read a fresh nonce inside the wallet lock, then run the submission.
 * Every call re-reads: retries after failure can never reuse a nonce.
 */
export async function withFreshNonce<N, T>(
  key: string,
  queue: SubmissionQueue,
  getNonce: () => Promise<N>,
  task: (nonce: N) => Promise<T>
): Promise<T> {
  return queue.runSerialized(key, async () => task(await getNonce()));
}
