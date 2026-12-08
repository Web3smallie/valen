/**
 * Offline tests for the submission serializer. A fake chain hands out
 * sequential nonces with controllable latency and failures — no network,
 * no keys, fully deterministic.
 */
import { describe, it, expect } from "vitest";
import { SubmissionQueue, withFreshNonce } from "./nonceCoordinator.js";

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Fake chain: strict sequential nonces, records every read and send. */
function fakeChain() {
  let counter = 0n;
  const reads: number[] = [];
  const sends: bigint[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  return {
    reads,
    sends,
    maxInFlight: () => maxInFlight,
    getNonce: async () => {
      await sleep(1);
      reads.push(Number(counter));
      return counter++;
    },
    send: async (nonce: bigint) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await sleep(5);
      sends.push(nonce);
      inFlight -= 1;
      return `tx-${nonce}`;
    },
  };
}

describe("SubmissionQueue", () => {
  it("serializes concurrent submissions: distinct sequential nonces, no overlap", async () => {
    const queue = new SubmissionQueue();
    const chain = fakeChain();
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        withFreshNonce(`wallet-${i % 2}`, queue, chain.getNonce, chain.send)
      )
    );
    // Two wallet queues ran; nonces are globally unique across both.
    expect(new Set(chain.sends).size).toBe(10);
    expect(results).toHaveLength(10);
    expect(queue.pendingQueueCount()).toBe(0);
  });

  it("never overlaps tasks on the same key", async () => {
    const queue = new SubmissionQueue();
    const chain = fakeChain();
    await Promise.all(
      Array.from({ length: 8 }, () => withFreshNonce("solo", queue, chain.getNonce, chain.send))
    );
    expect(chain.maxInFlight()).toBe(1);
    expect([...chain.sends].sort((a, b) => Number(a - b))).toEqual(chain.sends);
    expect(new Set(chain.sends).size).toBe(8);
  });

  it("releases the lock on failure and refreshes the nonce for the retry", async () => {
    const queue = new SubmissionQueue();
    const chain = fakeChain();
    let attempts = 0;
    const flaky = async (nonce: bigint): Promise<string> => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("simulated broadcast failure");
      }
      return chain.send(nonce);
    };
    await expect(withFreshNonce("w", queue, chain.getNonce, flaky)).rejects.toThrow(
      "simulated broadcast failure"
    );
    // Retry re-reads: consumes the NEXT nonce, never the failed one.
    const receipt = await withFreshNonce("w", queue, chain.getNonce, flaky);
    expect(receipt).toBe("tx-1");
    expect(chain.reads).toEqual([0, 1]);
    expect(queue.pendingQueueCount()).toBe(0);
  });

  it("a predecessor failure never blocks later submissions", async () => {
    const queue = new SubmissionQueue();
    const chain = fakeChain();
    const first = withFreshNonce("w", queue, chain.getNonce, async () => {
      throw new Error("boom");
    });
    const second = withFreshNonce("w", queue, chain.getNonce, chain.send);
    await expect(first).rejects.toThrow("boom");
    await expect(second).resolves.toBe("tx-1");
  });

  it("different wallet keys proceed independently", async () => {
    const queue = new SubmissionQueue();
    let concurrent = 0;
    let sawParallel = false;
    const slow = async () => {
      concurrent += 1;
      sawParallel = sawParallel || concurrent > 1;
      await sleep(10);
      concurrent -= 1;
    };
    await Promise.all([
      queue.runSerialized("arc", slow),
      queue.runSerialized("ccd", slow),
    ]);
    expect(sawParallel).toBe(true);
  });
});
