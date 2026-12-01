/**
 * Tests for the bounded backward loan scan: nextLoanId gating, chunk
 * bounds, early termination, aggregation, backoff, truncation, and
 * fail-partial behavior. RPC is mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../rpc.js', () => ({
  readContract: vi.fn(),
  getLogs: vi.fn(),
}));

import * as rpc from '../rpc.js';
import {
  LOAN_REGISTRY_DEPLOY_BLOCK,
  MAX_SCAN_CHUNKS,
  MAX_SCAN_LOAN_READS,
  SCAN_CHUNK_BLOCKS,
  isDisbursedStatus,
  isTerminalStatus,
  scanAgentLoanTotals,
} from './loanScan.js';

const OWNER = '0x786d491fb520f3d9d9c7e62156c879fe52d6921e';
const PIN = { blockNumber: 75026000n } as const;
const TO_BLOCK = LOAN_REGISTRY_DEPLOY_BLOCK + 20000n;

beforeEach(() => {
  vi.mocked(rpc.readContract).mockReset();
  vi.mocked(rpc.getLogs).mockReset();
});

function loanView(agentId: bigint, principal: bigint, status: number) {
  return { agentId, borrower: OWNER, principal, status };
}

function mockNextLoanId(count: bigint) {
  vi.mocked(rpc.readContract).mockResolvedValueOnce(count as never);
}

describe('loanScan', () => {
  it('returns zeros without scanning when no loans exist', async () => {
    mockNextLoanId(0n);
    const result = await scanAgentLoanTotals(1n, { toBlock: TO_BLOCK, pin: PIN, sleep: async () => {} });
    expect(result.complete).toBe(true);
    expect(result.totals).toEqual({ totalBorrowed: 0n, totalRepaid: 0n, activeLoans: 0 });
    expect(vi.mocked(rpc.getLogs)).not.toHaveBeenCalled();
  });

  it('starts at deployment, alternates ends, chunks under 9,999 blocks', async () => {
    mockNextLoanId(1n);
    // Force three chunks: hide the single loan until the third.
    vi.mocked(rpc.getLogs)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ args: { loanId: 0n } }] as never);
    vi.mocked(rpc.readContract)
      .mockResolvedValueOnce(loanView(1n, 1n, 4) as never)
      .mockResolvedValueOnce(1n as never);
    const result = await scanAgentLoanTotals(1n, { toBlock: TO_BLOCK, pin: PIN, sleep: async () => {} });
    expect(result.complete).toBe(true);
    const calls = vi.mocked(rpc.getLogs).mock.calls;
    expect(calls.length).toBe(3);
    const [first, second, third] = calls.map(
      ([params]) => params as { fromBlock: bigint; toBlock: bigint },
    );
    // First chunk starts at the deployment block (forward).
    expect(first?.fromBlock).toBe(LOAN_REGISTRY_DEPLOY_BLOCK);
    // Second chunk ends at the pinned tip (backward).
    expect(second?.toBlock).toBe(TO_BLOCK);
    // Third continues forward where the first left off.
    expect(third?.fromBlock).toBe((first?.toBlock as bigint) + 1n);
    for (const chunk of [first, second, third]) {
      expect(chunk.toBlock - chunk.fromBlock + 1n).toBeLessThanOrEqual(SCAN_CHUNK_BLOCKS);
      expect(chunk.toBlock - chunk.fromBlock + 1n).toBeLessThan(9999n);
      expect(chunk.fromBlock).toBeGreaterThanOrEqual(LOAN_REGISTRY_DEPLOY_BLOCK);
      expect(chunk.toBlock).toBeLessThanOrEqual(TO_BLOCK);
    }
    expect(result.chunksScanned).toBe(3);
  });

  it('stops early once every loan ID is seen', async () => {
    mockNextLoanId(2n);
    vi.mocked(rpc.getLogs).mockResolvedValue([{ args: { loanId: 0n } }, { args: { loanId: 1n } }] as never);
    vi.mocked(rpc.readContract).mockImplementation(async (params) => {
      const typed = params as { functionName: string };
      return (typed.functionName === 'totalRecovered' ? 1n : loanView(1n, 1n, 4)) as never;
    });
    const result = await scanAgentLoanTotals(1n, { toBlock: TO_BLOCK, pin: PIN, sleep: async () => {} });
    expect(result.complete).toBe(true);
    expect(vi.mocked(rpc.getLogs)).toHaveBeenCalledTimes(1);
    expect(result.loansSeen).toBe(2);
  });

  it('never scans below the deployment block', async () => {
    mockNextLoanId(50n);
    vi.mocked(rpc.getLogs).mockResolvedValue([]);
    const narrow = LOAN_REGISTRY_DEPLOY_BLOCK + 100n;
    await scanAgentLoanTotals(1n, { toBlock: narrow, pin: PIN, sleep: async () => {} });
    for (const [params] of vi.mocked(rpc.getLogs).mock.calls) {
      const typed = params as { fromBlock: bigint; toBlock: bigint };
      expect(typed.fromBlock).toBeGreaterThanOrEqual(LOAN_REGISTRY_DEPLOY_BLOCK);
      expect(typed.toBlock).toBeLessThanOrEqual(narrow);
    }
  });

  it('aggregates one agent totals with the pin on every read', async () => {
    mockNextLoanId(2n);
    vi.mocked(rpc.getLogs).mockResolvedValue([{ args: { loanId: 0n } }, { args: { loanId: 1n } }] as never);
    vi.mocked(rpc.readContract)
      .mockResolvedValueOnce(loanView(1n, 10_000_000n, 4) as never)
      .mockResolvedValueOnce(loanView(2n, 99_000_000n, 4) as never)
      .mockResolvedValueOnce(4_000_000n as never);
    const result = await scanAgentLoanTotals(1n, { toBlock: TO_BLOCK, pin: PIN, sleep: async () => {} });
    expect(result.complete).toBe(true);
    expect(result.totals).toEqual({ totalBorrowed: 10_000_000n, totalRepaid: 4_000_000n, activeLoans: 1 });
    for (const [params] of vi.mocked(rpc.readContract).mock.calls) {
      expect(params).toMatchObject({ blockNumber: PIN.blockNumber });
    }
  });

  it('retries rate-limited chunks with backoff, then succeeds', async () => {
    mockNextLoanId(1n);
    const sleeps: number[] = [];
    vi.mocked(rpc.getLogs)
      .mockRejectedValueOnce(new Error('429 Too Many Requests'))
      .mockResolvedValue([{ args: { loanId: 0n } }] as never);
    vi.mocked(rpc.readContract).mockImplementation(async (params) => {
      const typed = params as { functionName: string };
      return (typed.functionName === 'totalRecovered' ? 1n : loanView(1n, 1n, 4)) as never;
    });
    const result = await scanAgentLoanTotals(1n, {
      toBlock: TO_BLOCK,
      pin: PIN,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    });
    expect(result.complete).toBe(true);
    expect(sleeps).toEqual([1000]);
  });

  it('pauses briefly between chunks', async () => {
    mockNextLoanId(1n);
    const sleeps: number[] = [];
    vi.mocked(rpc.getLogs)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ args: { loanId: 0n } }] as never);
    vi.mocked(rpc.readContract)
      .mockResolvedValueOnce(loanView(1n, 1n, 4) as never)
      .mockResolvedValueOnce(1n as never);
    const result = await scanAgentLoanTotals(1n, {
      toBlock: TO_BLOCK,
      pin: PIN,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
    });
    expect(result.complete).toBe(true);
    expect(sleeps).toEqual([250]);
  });

  it('persistent chunk failure yields partial totals with a note', async () => {
    mockNextLoanId(1n);
    vi.mocked(rpc.getLogs).mockRejectedValue(new Error('boom'));
    const result = await scanAgentLoanTotals(1n, { toBlock: TO_BLOCK, pin: PIN, sleep: async () => {} });
    expect(result.complete).toBe(false);
    expect(result.totals).toEqual({ totalBorrowed: 0n, totalRepaid: 0n, activeLoans: 0 });
    expect(result.notes.join(' ')).toContain('aborted');
  });

  it('nextLoanId failure yields null totals with a note', async () => {
    vi.mocked(rpc.readContract).mockRejectedValueOnce(new Error('boom'));
    const result = await scanAgentLoanTotals(1n, { toBlock: TO_BLOCK, pin: PIN, sleep: async () => {} });
    expect(result.complete).toBe(false);
    expect(result.totals).toBeNull();
  });

  it('truncates past the chunk cap with an explicit note', async () => {
    mockNextLoanId(10n ** 6n);
    vi.mocked(rpc.getLogs).mockResolvedValue([]);
    const far = LOAN_REGISTRY_DEPLOY_BLOCK + SCAN_CHUNK_BLOCKS * BigInt(MAX_SCAN_CHUNKS + 5);
    const result = await scanAgentLoanTotals(1n, { toBlock: far, pin: PIN, sleep: async () => {} });
    expect(result.complete).toBe(false);
    expect(result.chunksScanned).toBe(MAX_SCAN_CHUNKS);
    expect(result.notes.join(' ')).toContain('truncated');
  });

  it('caps loan reads with an explicit note', async () => {
    const count = BigInt(MAX_SCAN_LOAN_READS + 5);
    mockNextLoanId(count);
    const many = Array.from({ length: MAX_SCAN_LOAN_READS + 5 }, (_, i) => ({ args: { loanId: BigInt(i) } }));
    vi.mocked(rpc.getLogs).mockResolvedValue(many as never);
    vi.mocked(rpc.readContract).mockImplementation(async (params) => {
      const typed = params as { functionName: string };
      return (typed.functionName === 'totalRecovered' ? 1n : loanView(1n, 1n, 4)) as never;
    });
    const result = await scanAgentLoanTotals(1n, { toBlock: TO_BLOCK, pin: PIN, sleep: async () => {} });
    expect(result.complete).toBe(false);
    expect(result.notes.join(' ')).toContain('capped');
  });

  it('classifies terminal statuses 5, 6, 8 only', async () => {
    for (let status = 0; status <= 8; status += 1) {
      expect(isTerminalStatus(status)).toBe(status === 5 || status === 6 || status === 8);
    }
  });

  it('marks exactly Active and Defaulted as disbursed', async () => {
    for (let status = 0; status <= 8; status += 1) {
      expect(isDisbursedStatus(status)).toBe(status === 4 || status === 6);
    }
  });
});
