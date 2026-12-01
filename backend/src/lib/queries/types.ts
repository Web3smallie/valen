/**
 * Shared result type for the backend query layer.
 *
 * Queries return domain failures (unknown loan, unregistered wallet,
 * invalid proposal, …) as data instead of throwing, so REST routes and
 * future MCP tools map them to their own status/error shapes. Transport
 * failures still throw RpcError and invalid raw params still throw
 * ValidationError, exactly as the routes did before extraction.
 */
export type QueryResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; body: Record<string, unknown> };

export function ok<T>(data: T): QueryResult<T> {
  return { ok: true, data };
}

export function fail(status: number, body: Record<string, unknown>): QueryResult<never> {
  return { ok: false, status, body };
}

/**
 * Optional block pin for contract reads. Omit for default behavior
 * (latest view). MCP callers pin every read to one resolved block
 * number; REST callers omit it and behave exactly as before.
 */
export type BlockPin = { blockNumber: bigint } | { blockTag: 'latest' | 'finalized' };

export interface QueryOpts {
  readonly pin?: BlockPin;
}
