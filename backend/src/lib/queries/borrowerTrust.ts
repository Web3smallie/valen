/**
 * Borrower-trust integration boundary. Thin wrapper over the standalone
 * verifier's `verifyBorrower`: no verification logic is duplicated here.
 *
 * Production calls use live transports (Concordium testnet gRPC and the
 * backend's configured Arc RPC URL); tests inject stub dependencies.
 * The three-part verdict (identity, valenAgent, recipientApproval) and
 * `verifiedBorrower = identity AND valenAgent` are preserved exactly as
 * the verifier defines them. Recipient approval stays informational.
 *
 * Additive extension: `concordiumCrossCheck` compares the local verdict
 * against Concordium's hosted MCP reads as untrusted evidence, and
 * `nextSteps` guides unregistered borrowers to the registration
 * builders. Neither can change `verifiedBorrower`.
 */
import {
  LiveArcReads,
  LiveConcordiumNode,
  verifyBorrower,
  type BorrowerDependencies,
  type BorrowerRunInput,
  type BorrowerVerdict,
} from 'valen-verifier';
import { arcTestnet } from '../../config/arc.js';
import {
  buildNextSteps,
  finishCrossCheck,
  startHostedReads,
  type ConcordiumCrossCheck,
  type CrossCheckCache,
} from './concordiumCrossCheck.js';

export type { BorrowerRunInput, BorrowerVerdict, BorrowerDependencies };

export function liveBorrowerDeps(): BorrowerDependencies {
  const rpcUrl = arcTestnet.rpcUrls.default.http[0] ?? 'https://rpc.testnet.arc.io';
  return {
    concordium: new LiveConcordiumNode(),
    arc: new LiveArcReads(rpcUrl),
  };
}

export interface BorrowerTrustResult extends BorrowerVerdict {
  readonly concordiumCrossCheck: ConcordiumCrossCheck | null;
  readonly nextSteps: readonly string[];
}

export interface BorrowerTrustOptions {
  /** Default true. False skips the hosted cross-check (local verdict only). */
  readonly includeCrossCheck?: boolean;
  /** Injectable fetch for the hosted MCP calls (tests). */
  readonly mcpFetch?: typeof fetch;
  /** Explicit cross-check cache (tests). Defaults to the shared singleton. */
  readonly crossCheckCache?: CrossCheckCache;
}

export async function getBorrowerTrust(
  input: BorrowerRunInput,
  deps?: BorrowerDependencies,
  options: BorrowerTrustOptions = {},
): Promise<BorrowerTrustResult> {
  // Hosted reads start first so they run in parallel with local
  // verification. startHostedReads validates input before firing
  // anything and returns a cached triple with zero requests on hits.
  const started =
    options.includeCrossCheck === false
      ? null
      : startHostedReads(input, { fetchFn: options.mcpFetch, cache: options.crossCheckCache });
  // Local verification always runs, authoritative and independent of
  // hosted availability, results, or cache state.
  const verdict = await verifyBorrower(deps ?? liveBorrowerDeps(), input);
  const crossCheck =
    started === null
      ? null
      : await finishCrossCheck(started, verdict, { fetchFn: options.mcpFetch, cache: options.crossCheckCache });
  return { ...verdict, concordiumCrossCheck: crossCheck, nextSteps: buildNextSteps(verdict) };
}
