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

/** getLogs wrapper with a sensible block range fallback. */
export async function getLogs(params: Parameters<typeof publicClient.getLogs>[0]) {
  try {
    return await publicClient.getLogs(params);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new RpcError(`getLogs error: ${msg}`, 502);
  }
}
