/**
 * Thin wrappers around publicClient.readContract that normalise RPC errors
 * into a consistent shape the route handlers can re-throw.
 */
import { publicClient } from "../chain/publicClient.js";
import type { Abi, ContractFunctionArgs, ContractFunctionName } from "viem";

export class RpcError extends Error {
  readonly statusCode: number;
  constructor(msg: string, statusCode = 502) {
    super(msg);
    this.name    = "RpcError";
    this.statusCode = statusCode;
  }
}

export async function readContract<
  const TAbi extends Abi,
  TFn extends ContractFunctionName<TAbi, "view" | "pure">
>(params: {
  address: `0x${string}`;
  abi:     TAbi;
  functionName: TFn;
  args?:   ContractFunctionArgs<TAbi, "view" | "pure", TFn>;
  /**
   * Optional block pinning, threaded to the underlying call.
   * Omit both for default behavior (latest) — byte-identical to before.
   * Supply at most one; supplying both is a programmer error.
   */
  blockTag?: "latest" | "earliest" | "pending" | "safe" | "finalized";
  blockNumber?: bigint;
}) {
  if (params.blockTag !== undefined && params.blockNumber !== undefined) {
    throw new Error("readContract: blockTag and blockNumber are mutually exclusive");
  }
  try {
    // `params` passes through by reference: blockTag/blockNumber, when
    // present, reach the underlying viem call; when absent the call is
    // identical to before this parameter existed.
    return await publicClient.readContract(params as Parameters<typeof publicClient.readContract>[0]);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    // A revert means the contract rejected the call (bad argument, unapproved
    // asset, missing record) — report it as 422 with the message preserved so
    // genuine misconfiguration is never masked as "not found". Routes that can
    // distinguish absence (nextLoanId / agentOwner checks) return 404 themselves.
    if (msg.includes("revert") || msg.includes("execution reverted")) {
      throw new RpcError(`Contract read reverted: ${msg}`, 422);
    }
    throw new RpcError(`RPC error: ${msg}`, 502);
  }
}

export type MulticallEntry = {
  address: `0x${string}`;
  abi: Abi;
  functionName: string;
  args?: readonly unknown[];
};

export type MulticallOutcome =
  | { status: "success"; result: unknown }
  | { status: "failure"; error: unknown };

/** Transport-pressure signatures worth one more attempt (never reverts). */
const TRANSIENT_RE =
  /429|rate limit|rate-limit|fetch failed|failed to fetch|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|timeout|timed out|socket hang up|network error|503|504/i;

const MULTICALL_RETRY_DELAYS_MS = [1500, 4000];

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function errorText(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`;
  return String(error);
}

/**
 * Batch independent reads into ONE RPC request via Multicall3. Entries
 * default to allowFailure so one reverting read degrades instead of
 * failing the batch — callers map failures explicitly (same philosophy
 * as the reserve-availability rule).
 *
 * One subtlety: when the aggregate call itself hits transport pressure
 * (e.g. HTTP 429), viem smears that single failure across EVERY entry
 * as a per-entry failure. Retrying a genuine revert storm would be
 * pointless, so only an all-failed batch whose errors all look
 * transient is retried (bounded); anything else returns as-is, and a
 * transport throw surfaces as RpcError(502).
 */
export async function multicall(
  entries: readonly MulticallEntry[],
  opts: { blockNumber?: bigint } = {}
): Promise<MulticallOutcome[]> {
  const attempt = async (): Promise<MulticallOutcome[]> => {
    const results = await publicClient.multicall({
      contracts: entries.map((entry) => ({
        address: entry.address,
        abi: entry.abi,
        functionName: entry.functionName,
        args: entry.args,
      })) as Parameters<typeof publicClient.multicall>[0]["contracts"],
      allowFailure: true,
      ...(opts.blockNumber !== undefined ? { blockNumber: opts.blockNumber } : {}),
    });
    return results.map((entry) =>
      entry.status === "success"
        ? { status: "success" as const, result: entry.result }
        : { status: "failure" as const, error: entry.error }
    );
  };
  const smearedPressure = (outcomes: MulticallOutcome[]): boolean =>
    outcomes.length > 0 &&
    outcomes.every(
      (outcome) => outcome.status === "failure" && TRANSIENT_RE.test(errorText(outcome.error))
    );
  for (let retry = 0; ; retry += 1) {
    try {
      const outcomes = await attempt();
      if (retry < MULTICALL_RETRY_DELAYS_MS.length && smearedPressure(outcomes)) {
        await sleep(MULTICALL_RETRY_DELAYS_MS[retry] as number);
        continue;
      }
      if (smearedPressure(outcomes)) {
        throw new RpcError(
          `Multicall batch failed after ${retry + 1} attempts (rate limiting?): ${errorText(
            (outcomes[0] as { status: "failure"; error: unknown }).error
          ).slice(0, 200)}`,
          502
        );
      }
      return outcomes;
    } catch (err: unknown) {
      if (err instanceof RpcError) throw err;
      if (retry < MULTICALL_RETRY_DELAYS_MS.length && TRANSIENT_RE.test(errorText(err))) {
        await sleep(MULTICALL_RETRY_DELAYS_MS[retry] as number);
        continue;
      }
      const msg = errorText(err);
      throw new RpcError(`RPC error: ${msg}`, 502);
    }
  }
}

/** getLogs wrapper with a sensible block range fallback. */
export async function getLogs(params: Parameters<typeof publicClient.getLogs>[0]) {
  try {
    return await publicClient.getLogs(params);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new RpcError(`getLogs error: ${msg}`, 502);
  }
}
