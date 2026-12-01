/**
 * Query-level tests for pool.ts: full status shape and explicit reserve
 * availability (never a silent zero).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../rpc.js', () => ({
  readContract: vi.fn(),
  getLogs: vi.fn(),
}));

import * as rpc from '../rpc.js';
import { getPoolStatus } from './pool.js';

beforeEach(() => {
  vi.mocked(rpc.readContract).mockReset();
  vi.mocked(rpc.getLogs).mockReset();
});

function mockPool() {
  vi.mocked(rpc.readContract)
    .mockResolvedValueOnce(20_000_000n) // idleLedger
    .mockResolvedValueOnce(0n) // totalDeployed
    .mockResolvedValueOnce(20_000_000n) // totalAssets
    .mockResolvedValueOnce(1_000_000n) // sharePrice
    .mockResolvedValueOnce(20_000_000n) // totalShares
    .mockResolvedValueOnce(0n) // activeLoanCount
    .mockResolvedValueOnce(10n) // maxActiveLoans
    .mockResolvedValueOnce(true); // initializedLiquidity
}

describe('getPoolStatus', () => {
  it('returns pool state with an available reserve', async () => {
    mockPool();
    vi.mocked(rpc.readContract).mockResolvedValueOnce(5_000_000n); // totalContributed
    const status = await getPoolStatus();
    expect(status.idleLedger).toBe('20000000');
    expect(status.idleLedgerFormatted).toBe('20.000000');
    expect(status.totalDeployed).toBe('0');
    expect(status.activeLoanCount).toBe('0');
    expect(status.initializedLiquidity).toBe(true);
    expect(status.reserve).toEqual({ available: true, balance: '5000000', balanceFormatted: '5.000000' });
    expect(status.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });

  it('reports the reserve as explicitly unavailable instead of zero', async () => {
    mockPool();
    vi.mocked(rpc.readContract).mockRejectedValueOnce(new Error('execution reverted'));
    const status = await getPoolStatus();
    expect(status.reserve.available).toBe(false);
    expect(status.reserve.balance).toBeNull();
    expect(status.reserve.balanceFormatted).toBeNull();
    // Core pool reads are unaffected by the reserve failure.
    expect(status.idleLedger).toBe('20000000');
  });
});
