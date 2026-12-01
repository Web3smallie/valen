/**
 * Query-level tests for loans.ts: existence guards, detail assembly,
 * repayment math, and collateral mapping.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../rpc.js', () => ({
  readContract: vi.fn(),
  getLogs: vi.fn(),
}));

import * as rpc from '../rpc.js';
import { listLoans, getLoanDetail, getLoanRepayment, getLoanCollateral } from './loans.js';

const OWNER = '0x786d491fb520f3d9d9c7e62156c879fe52d6921e';

beforeEach(() => {
  vi.mocked(rpc.readContract).mockReset();
  vi.mocked(rpc.getLogs).mockReset();
});

describe('listLoans', () => {
  it('returns summaries from events plus getLoan', async () => {
    vi.mocked(rpc.getLogs).mockResolvedValueOnce([{ args: { loanId: 0n } }] as never);
    vi.mocked(rpc.readContract).mockResolvedValueOnce({
      agentId: 1n,
      borrower: OWNER,
      principal: 10_000_000n,
      status: 4,
    });
    const result = await listLoans(1, 20);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({ loanId: '0', statusName: 'Active', principalFormatted: '10.000000' });
  });
});

const VIEW = {
  agentId: 1n,
  borrower: '0x1111111111111111111111111111111111111111',
  lender: '0x2222222222222222222222222222222222222222',
  creditWallet: OWNER,
  principal: 10_000_000n,
  totalRepaymentDue: 11_000_000n,
  repaymentRateBps: 1000,
  status: 4,
  createdAt: 1000n,
  expiresAt: 87400n,
};

function mockDetail(flag: unknown, flagRejects = false) {
  const q = vi
    .mocked(rpc.readContract)
    .mockResolvedValueOnce(1n)
    .mockResolvedValueOnce(VIEW)
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce(0n)
    .mockResolvedValueOnce('0x0000000000000000000000000000000000000000');
  if (flagRejects) q.mockRejectedValueOnce(new Error('execution reverted'));
  else q.mockResolvedValueOnce(flag);
}

describe('getLoanDetail', () => {
  it('returns 404 for loanId >= nextLoanId (phantom guard)', async () => {
    vi.mocked(rpc.readContract).mockResolvedValueOnce(0n);
    const result = await getLoanDetail(0n);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(404);
      expect(result.body).toEqual({ error: 'Loan 0 does not exist' });
    }
    expect(vi.mocked(rpc.readContract)).toHaveBeenCalledTimes(1);
  });

  it('assembles the full detail shape', async () => {
    mockDetail(true);
    const result = await getLoanDetail(0n);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.loanId).toBe('0');
      expect(result.data.principal).toBe('10000000');
      expect(result.data.statusName).toBe('Active');
      expect(result.data.directDisbursement).toBe(true);
      expect(result.data.duration).toBe('86400');
      expect(result.data.milestones).toEqual([]);
      expect(result.data.budget).toEqual([]);
    }
  });

  it('defaults directDisbursement to false when the V4 getter is missing', async () => {
    mockDetail(undefined, true);
    const result = await getLoanDetail(0n);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.directDisbursement).toBe(false);
    }
  });
});

describe('getLoanRepayment', () => {
  it('returns 404 for loanId >= nextLoanId (phantom guard)', async () => {
    vi.mocked(rpc.readContract).mockResolvedValueOnce(2n);
    const result = await getLoanRepayment(2n);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(404);
  });

  it('computes outstanding as due minus recovered', async () => {
    vi.mocked(rpc.readContract)
      .mockResolvedValueOnce(5n)
      .mockResolvedValueOnce(4_000_000n)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce({ totalRepaymentDue: 11_000_000n });
    const result = await getLoanRepayment(0n);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.outstanding).toBe('7000000');
      expect(result.data.outstandingFormatted).toBe('7.000000');
      expect(result.data.isFullyRepaid).toBe(false);
    }
  });

  it('clamps outstanding at zero when recovered exceeds due', async () => {
    vi.mocked(rpc.readContract)
      .mockResolvedValueOnce(5n)
      .mockResolvedValueOnce(12_000_000n)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce({ totalRepaymentDue: 11_000_000n });
    const result = await getLoanRepayment(0n);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.outstanding).toBe('0');
      expect(result.data.isFullyRepaid).toBe(true);
    }
  });
});

describe('getLoanCollateral', () => {
  it('returns 404 for loanId >= nextLoanId (phantom guard)', async () => {
    vi.mocked(rpc.readContract).mockResolvedValueOnce(1n);
    const result = await getLoanCollateral(7n);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.status).toBe(404);
  });

  it('maps the reservation tuple', async () => {
    vi.mocked(rpc.readContract)
      .mockResolvedValueOnce(5n)
      .mockResolvedValueOnce(['0xabcabcabcabcabcabcabcabcabcabcabcabcabca', '0xdefdefdefdefdefdefdefdefdefdefdefdefdefd', 3_000_000n, false] as const);
    const result = await getLoanCollateral(0n);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.amount).toBe('3000000');
      expect(result.data.amountFormatted).toBe('3.000000');
      expect(result.data.resolved).toBe(false);
    }
  });
});
