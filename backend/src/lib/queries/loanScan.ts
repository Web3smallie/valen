/**
 * Bounded chunked scan of LoanRequested events for one agent's loan
 * totals. Built for the MCP credit tool, where the unbounded
 * from-block-0 scan is unusable: public RPC nodes reject wide ranges.
 *
 * Strategy: read nextLoanId (pinned), then scan BIDIRECTIONALLY from
 * both ends — first chunk starts at the deployment block, then the
 * pinned tip, alternating — in chunks strictly under 9,999 blocks.
 * Loan IDs are dense from 0, so collection stops early — with COMPLETE
 * totals — once every ID below nextLoanId has been seen, whether loans
 * cluster old or recent. Chunk/loan caps and any failure degrade to
 * explicitly partial data, never silent gaps.
 *
 * Bounds (all explicit in the result, never silent):
 * - Never scans below the LoanRegistry deployment block.
 * - Chunks strictly under 9,999 blocks, capped at `toBlock`.
 * - Per-chunk retries with backoff on any failure; persistent failure
 *   aborts into explicitly partial data with the cause in the note.
 * - Total chunk and loan-read caps with truncation notes.
 */
import { contracts } from '../../config/contracts.js';
import { LoanRegistryAbi } from '../../abis/LoanRegistry.js';
import { RevenueRouterAbi } from '../../abis/RevenueRouter.js';
import { getLogs, readContract } from '../rpc.js';
import { LOAN_REQUESTED_EVENT, type LoanViewLite } from '../loanEvents.js';
import type { BlockPin } from './types.js';

/**
 * LoanRegistry proxy deployment block on Arc testnet.
 * Provenance: binary search on getCode(loanRegistry proxy):
 * empty at 65968593, code at 65968594 (measured 2026-12-01).
 * Re-verify with: cast code 0x253B68c7a2D646561387Dc0958A6C176a30a6f8d
 * --block <N> --rpc-url https://rpc.testnet.arc.io
 */
export const LOAN_REGISTRY_DEPLOY_BLOCK = 65968594n;

/** Chunk width in blocks. Strictly under the 9,999-block RPC ceiling. */
export const SCAN_CHUNK_BLOCKS = 9998n;

/** Backstop on chunks per scan; hitting it reports truncation, not data. */
export const MAX_SCAN_CHUNKS = 250;

/** Backstop on per-loan reads per scan; hitting it reports truncation. */
export const MAX_SCAN_LOAN_READS = 500;

const BACKOFF_MS = [1000, 3000, 8000];

/** Polite pause between chunks to stay under RPC rate limits. */
const INTER_CHUNK_DELAY_MS = 250;

/**
 * Statuses that close a loan. Mirrors the canonical rule in
 * lib/loanEvents.ts (5 Repaid, 6 Defaulted, 8 Cancelled); pinned by
 * unit test since that module cannot be edited in this phase.
 */
const TERMINAL_STATUSES = new Set([5, 6, 8]);

export function isTerminalStatus(status: number): boolean {
  return TERMINAL_STATUSES.has(status);
}

/**
 * States proving the loan was actually funded/disbursed, derived from
 * LoanRegistry transitions (not labels):
 * - Active (4): the ONLY output of markFunded (onlyVault, emits
 *   LoanFunded). Funded (3) is never assigned in V1.
 * - Defaulted (6): reachable only via Active (markDefault requires
 *   it), and still carries live debt — garnishment continues and the
 *   loan can still transition to Repaid.
 * Excluded: Requested (0), PendingApproval (1), Approved (2) — never
 * disbursed; Repaid (5) — fully recovered by construction (the router
 * only calls markRepaid at totalRecovered >= due); Expired (7) and
 * Cancelled (8) — never assigned in V1.
 */
export function isDisbursedStatus(status: number): boolean {
  return status === 4 || status === 6;
}

export interface AgentLoanTotals {
  readonly totalBorrowed: bigint;
  readonly totalRepaid: bigint;
  readonly activeLoans: number;
}

export interface LoanScanResult {
  readonly totals: AgentLoanTotals | null;
  /** False when truncated, capped, or aborted: totals (if any) are partial. */
  readonly complete: boolean;
  readonly notes: string[];
  readonly chunksScanned: number;
  readonly loansSeen: number;
}

export interface LoanScanOpts {
  readonly toBlock: bigint;
  readonly pin: BlockPin;
  readonly sleep?: (ms: number) => Promise<void>;
}

type LoanReqLog = { args?: { loanId?: bigint } };

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Scan one agent's loan totals over (LOAN_REGISTRY_DEPLOY_BLOCK, toBlock].
 * All contract reads carry the caller's pin; event ranges never exceed
 * SCAN_CHUNK_BLOCKS. Never throws for chain problems: failures yield
 * partial results with notes.
 */
export async function scanAgentLoanTotals(
  agentId: bigint,
  opts: LoanScanOpts,
): Promise<LoanScanResult> {
  const { toBlock, pin } = opts;
  const sleep = opts.sleep ?? defaultSleep;
  const notes: string[] = [];
  if (toBlock < LOAN_REGISTRY_DEPLOY_BLOCK) {
    return {
      totals: { totalBorrowed: 0n, totalRepaid: 0n, activeLoans: 0 },
      complete: true,
      notes: ['Pinned block predates the LoanRegistry deployment; no loans can exist.'],
      chunksScanned: 0,
      loansSeen: 0,
    };
  }

  let nextLoanId: bigint;
  try {
    nextLoanId = (await readContract({
      address: contracts.loanRegistry,
      abi: LoanRegistryAbi,
      functionName: 'nextLoanId',
      ...(pin as { blockNumber?: bigint; blockTag?: 'finalized' | 'latest' }),
    })) as bigint;
  } catch {
    notes.push('Could not read nextLoanId; loan totals unavailable.');
    return { totals: null, complete: false, notes, chunksScanned: 0, loansSeen: 0 };
  }
  if (nextLoanId === 0n) {
    return {
      totals: { totalBorrowed: 0n, totalRepaid: 0n, activeLoans: 0 },
      complete: true,
      notes: [],
      chunksScanned: 0,
      loansSeen: 0,
    };
  }

  const seen = new Set<bigint>();
  let chunksScanned = 0;
  let loCursor = LOAN_REGISTRY_DEPLOY_BLOCK;
  let hiCursor = toBlock;
  let forwardTurn = true;
  let truncated = false;
  let abortedAt: string | null = null;

  // Bidirectional scan: the first chunk starts at the deployment block,
  // then alternates with chunks from the pinned tip, so loans surface
  // fast whether they cluster old or recent. Collection stops the
  // moment every ID below nextLoanId has been seen (IDs are dense).
  while (loCursor <= hiCursor && BigInt(seen.size) < nextLoanId) {
    if (chunksScanned >= MAX_SCAN_CHUNKS) {
      truncated = true;
      notes.push(
        `Scan truncated after ${MAX_SCAN_CHUNKS} chunks over ${loCursor}-${hiCursor}; totals below are partial.`,
      );
      break;
    }
    let chunkStart: bigint;
    let chunkEnd: bigint;
    if (forwardTurn) {
      chunkStart = loCursor;
      const end = loCursor + SCAN_CHUNK_BLOCKS - 1n;
      chunkEnd = end > hiCursor ? hiCursor : end;
    } else {
      chunkEnd = hiCursor;
      const start = hiCursor - SCAN_CHUNK_BLOCKS + 1n;
      chunkStart = start < loCursor ? loCursor : start;
    }
    forwardTurn = !forwardTurn;
    let logs: LoanReqLog[] | null = null;
    let attempt = 0;
    let lastError = '';
    for (;;) {
      try {
        logs = (await getLogs({
          address: contracts.loanRegistry,
          event: LOAN_REQUESTED_EVENT,
          fromBlock: chunkStart,
          toBlock: chunkEnd,
        })) as unknown as LoanReqLog[];
        break;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        // Retry transient and rate-limit failures with backoff; anything
        // persistent aborts the scan into explicitly partial data.
        if (attempt < BACKOFF_MS.length) {
          await sleep(BACKOFF_MS[attempt] as number);
          attempt += 1;
          continue;
        }
        abortedAt = `${chunkStart}-${chunkEnd}: ${lastError.slice(0, 160)}`;
        break;
      }
    }
    if (logs === null) {
      break;
    }
    for (const log of logs) {
      if (log.args?.loanId !== undefined) {
        seen.add(log.args.loanId);
      }
    }
    chunksScanned += 1;
    if (chunkStart === loCursor && chunkEnd === hiCursor) {
      break;
    }
    if (chunkEnd === hiCursor) {
      hiCursor = chunkStart - 1n;
    } else {
      loCursor = chunkEnd + 1n;
    }
    if (loCursor > hiCursor || BigInt(seen.size) >= nextLoanId) {
      break;
    }
    await sleep(INTER_CHUNK_DELAY_MS);
  }

  if (abortedAt !== null) {
    notes.push(`Event scan aborted at chunk ${abortedAt} after retries; totals below are partial.`);
  }

  const loanIds = [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const limited = loanIds.slice(0, MAX_SCAN_LOAN_READS);
  if (loanIds.length > limited.length) {
    truncated = true;
    notes.push(`Loan reads capped at ${MAX_SCAN_LOAN_READS} of ${loanIds.length} seen; totals below are partial.`);
  }

  let totalBorrowed = 0n;
  let totalRepaid = 0n;
  let activeLoans = 0;
  try {
    const views = await Promise.all(
      limited.map((loanId) =>
        readContract({
          address: contracts.loanRegistry,
          abi: LoanRegistryAbi,
          functionName: 'getLoan',
          ...(pin as { blockNumber?: bigint; blockTag?: 'finalized' | 'latest' }),
          args: [loanId],
        }),
      ),
    );
    const mine: bigint[] = [];
    views.forEach((view, index) => {
      const lite = view as LoanViewLite;
      if (lite.agentId === agentId) {
        mine.push(limited[index] as bigint);
        totalBorrowed += lite.principal;
        if (!isTerminalStatus(lite.status)) {
          activeLoans += 1;
        }
      }
    });
    if (mine.length > 0) {
      const recovered = await Promise.all(
        mine.map(
          (loanId) =>
            readContract({
              address: contracts.revenueRouter,
              abi: RevenueRouterAbi,
              functionName: 'totalRecovered',
              ...(pin as { blockNumber?: bigint; blockTag?: 'finalized' | 'latest' }),
              args: [loanId],
            }) as Promise<bigint>,
        ),
      );
      totalRepaid = recovered.reduce((acc, value) => acc + value, 0n);
    }
  } catch {
    notes.push('Per-loan reads failed partway; totals below are partial.');
    return {
      totals: { totalBorrowed, totalRepaid, activeLoans },
      complete: false,
      notes,
      chunksScanned,
      loansSeen: loanIds.length,
    };
  }

  const allSeen = BigInt(seen.size) >= nextLoanId;
  if (!allSeen && !truncated && abortedAt === null) {
    notes.push(
      `Scan reached the deployment block with ${seen.size} of ${nextLoanId} loan IDs observed; totals below are partial.`,
    );
  }
  const complete = !truncated && abortedAt === null && allSeen;
  return {
    totals: { totalBorrowed, totalRepaid, activeLoans },
    complete,
    notes,
    chunksScanned,
    loansSeen: loanIds.length,
  };
}
