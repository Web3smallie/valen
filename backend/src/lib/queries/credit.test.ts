/**
 * Query-level tests for credit.ts. RPC is mocked; these assert the same
 * reads, guards, and shapes the REST routes relied on.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../rpc.js', () => ({
  readContract: vi.fn(),
  getLogs: vi.fn(),
  multicall: vi.fn(),
}));

import * as rpc from '../rpc.js';
import { getAgentByWallet, getAgentIdentity, getAgentCredit, getAgentLoans, getAgentOutstanding, getAgentReservation } from './credit.js';

const WALLET = '0x786d491fb520f3d9d9c7e62156c879fe52d6921e' as `0x${string}`;
const ZERO = '0x0000000000000000000000000000000000000000';

const ok = (result: unknown) => ({ status: 'success', result }) as never;

beforeEach(() => {
  vi.mocked(rpc.readContract).mockReset();
  vi.mocked(rpc.getLogs).mockReset();
  vi.mocked(rpc.multicall).mockReset();
});

describe('getAgentByWallet', () => {
  it('returns the agent lookup for a registered wallet', async () => {
    vi.mocked(rpc.readContract).mockResolvedValueOnce(1n);
    const result = await getAgentByWallet(WALLET);
    expect(result).toEqual({ ok: true, data: { wallet: WALLET, agentId: '1', isRegistered: true } });
    expect(vi.mocked(rpc.readContract).mock.calls[0][0]).toMatchObject({
      functionName: 'walletToAgent',
      args: [WALLET],
    });
  });

  it('returns 404 for an unregistered wallet', async () => {
    vi.mocked(rpc.readContract).mockResolvedValueOnce(0n);
    const result = await getAgentByWallet(WALLET);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(404);
      expect(result.body).toEqual({ error: 'Wallet is not registered as a Valen agent' });
    }
  });
});

describe('getAgentIdentity', () => {
  it('returns owner, wallet count, and ERC-8004 ref', async () => {
    vi.mocked(rpc.readContract)
      .mockResolvedValueOnce(WALLET)
      .mockResolvedValueOnce(2n)
      .mockResolvedValueOnce(0n);
    const result = await getAgentIdentity(1n);
    expect(result).toEqual({
      ok: true,
      data: { agentId: '1', owner: WALLET, walletCount: '2', erc8004TokenId: '0' },
    });
  });

  it('returns 404 for a nonexistent agent without further reads', async () => {
    vi.mocked(rpc.readContract).mockResolvedValueOnce(ZERO);
    const result = await getAgentIdentity(999n);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(404);
      expect(result.body).toEqual({ error: 'Agent 999 does not exist' });
    }
    expect(vi.mocked(rpc.readContract)).toHaveBeenCalledTimes(1);
  });
});

describe('getAgentCredit', () => {
  it('returns 404 for a nonexistent agent without further reads', async () => {
    vi.mocked(rpc.multicall).mockResolvedValueOnce([
      ok(ZERO),
      ok(0n),
      ok([0n, 0n, 0n, false, 0n, 0n]),
    ]);
    const result = await getAgentCredit(999n);
    expect(result.ok).toBe(false);
    expect(vi.mocked(rpc.multicall)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(rpc.readContract)).not.toHaveBeenCalled();
  });

  it('keys CreditRegistry reads by agentId and derives totals from on-chain loans', async () => {
    vi.mocked(rpc.multicall).mockResolvedValueOnce([
      ok(WALLET),
      ok(50_000_000n),
      ok([10_000_000n, 3n, 1n, true, 5_000_000n, 7_000_000n]),
    ]);
    vi.mocked(rpc.readContract)
      .mockResolvedValueOnce(3n)
      .mockResolvedValueOnce({ agentId: 1n, borrower: WALLET, principal: 10_000_000n, status: 4 })
      .mockResolvedValueOnce({ agentId: 2n, borrower: WALLET, principal: 99_000_000n, status: 4 })
      .mockResolvedValueOnce({ agentId: 1n, borrower: WALLET, principal: 5_000_000n, status: 5 })
      .mockResolvedValueOnce(4_000_000n)
      .mockResolvedValueOnce(5_500_000n);
    const result = await getAgentCredit(1n);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.agentId).toBe('1');
      expect(result.data.limit).toBe('50000000');
      expect(result.data.limitFormatted).toBe('50.000000');
      expect(result.data.record).toEqual({
        totalBorrowed: '15000000',
        totalRepaid: '9500000',
        activeLoans: '1',
        completedLoans: '3',
        defaultedLoans: '1',
      });
    }
    const batch = vi.mocked(rpc.multicall).mock.calls[0][0] as ReadonlyArray<{ functionName: string; args: unknown }>;
    expect(batch[0]).toMatchObject({ functionName: 'agentOwner', args: [1n] });
    expect(batch[1]).toMatchObject({ functionName: 'getLimit', args: [1n] });
    expect(batch[2]).toMatchObject({ functionName: 'credits', args: [1n] });
  });
});

describe('getAgentLoans', () => {
  const OWNER = WALLET;
  it('filters by on-chain agentId and paginates after filtering', async () => {
    vi.mocked(rpc.readContract)
      .mockResolvedValueOnce(2n)
      .mockResolvedValueOnce({ agentId: 1n, borrower: OWNER, principal: 10_000_000n, status: 4 })
      .mockResolvedValueOnce({ agentId: 2n, borrower: OWNER, principal: 1_000_000n, status: 4 });
    const result = await getAgentLoans(1n, 1, 20);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ loanId: '0', agentId: '1', statusName: 'Active' });
  });
});

describe('getAgentReservation', () => {
  it('reads the reservation ledger pinned to the caller block', async () => {
    vi.mocked(rpc.readContract).mockResolvedValueOnce(3_000_000n);
    const result = await getAgentReservation(1n, { pin: { blockNumber: 424242n } });
    expect(result).toBe(3_000_000n);
    expect(vi.mocked(rpc.readContract).mock.calls[0]?.[0]).toMatchObject({
      functionName: 'outstandingPrincipal',
      args: [1n],
      blockNumber: 424242n,
    });
  });
});

describe('getAgentOutstanding', () => {
  const OWNER = WALLET;
  const PIN = { blockNumber: 424242n } as const;

  it('returns zero exposure when no loans exist', async () => {
    vi.mocked(rpc.readContract).mockResolvedValueOnce(0n);
    const result = await getAgentOutstanding(1n, { pin: PIN });
    expect(result).toEqual({ outstanding: 0n, openLoans: 0, capped: false, note: null });
    expect(vi.mocked(rpc.readContract)).toHaveBeenCalledTimes(1);
  });

  it('sums due-minus-recovered over open agent loans only', async () => {
    vi.mocked(rpc.readContract)
      .mockResolvedValueOnce(3n)
      .mockResolvedValueOnce({ agentId: 1n, borrower: OWNER, principal: 10_000_000n, status: 4, totalRepaymentDue: 11_000_000n })
      .mockResolvedValueOnce({ agentId: 1n, borrower: OWNER, principal: 5_000_000n, status: 5, totalRepaymentDue: 5_500_000n })
      .mockResolvedValueOnce({ agentId: 2n, borrower: OWNER, principal: 9_000_000n, status: 4, totalRepaymentDue: 9_900_000n })
      .mockResolvedValueOnce(4_000_000n);
    const result = await getAgentOutstanding(1n, { pin: PIN });
    expect(result).toEqual({ outstanding: 7_000_000n, openLoans: 1, capped: false, note: null });
    for (const [params] of vi.mocked(rpc.readContract).mock.calls) {
      expect(params).toMatchObject({ blockNumber: PIN.blockNumber });
    }
    expect(vi.mocked(rpc.getLogs)).not.toHaveBeenCalled();
  });

  it('clamps over-recovered loans at zero', async () => {
    vi.mocked(rpc.readContract)
      .mockResolvedValueOnce(1n)
      .mockResolvedValueOnce({ agentId: 1n, borrower: OWNER, principal: 1n, status: 4, totalRepaymentDue: 10n })
      .mockResolvedValueOnce(99n);
    const result = await getAgentOutstanding(1n, { pin: PIN });
    expect(result.outstanding).toBe(0n);
  });

  it('reports capped instead of enumerating past the bound', async () => {
    vi.mocked(rpc.readContract).mockResolvedValueOnce(1000000n);
    const result = await getAgentOutstanding(1n, { pin: PIN });
    expect(result.outstanding).toBeNull();
    expect(result.capped).toBe(true);
    expect(result.note).toContain('capped');
    expect(vi.mocked(rpc.readContract)).toHaveBeenCalledTimes(1);
  });

  it.each([
    [0, false],
    [1, false],
    [2, false],
    [3, false],
    [4, true],
    [5, false],
    [6, true],
    [7, false],
    [8, false],
  ])('status %i contributes to outstanding debt iff disbursed (%s)', async (status, contributes) => {
    vi.mocked(rpc.readContract)
      .mockResolvedValueOnce(1n)
      .mockResolvedValueOnce({ agentId: 1n, borrower: OWNER, principal: 10_000_000n, status, totalRepaymentDue: 11_000_000n })
      .mockResolvedValueOnce(4_000_000n);
    const result = await getAgentOutstanding(1n, { pin: PIN });
    expect(result.outstanding).toBe(contributes ? 7_000_000n : 0n);
    expect(result.openLoans).toBe(contributes ? 1 : 0);
  });
});
