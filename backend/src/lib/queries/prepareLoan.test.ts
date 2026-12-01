/**
 * Query-level tests for prepareLoan.ts: validation behavior, failure
 * shapes, and ABI-version-correct calldata (selector-pinned).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../rpc.js', () => ({
  readContract: vi.fn(),
  getLogs: vi.fn(),
}));

import * as rpc from '../rpc.js';
import { prepareLoanCalldata, type ProposalBody } from './prepareLoan.js';

const BASE: ProposalBody = {
  agentId: '1',
  creditWallet: '0x786d491fb520f3d9d9c7e62156c879fe52d6921e',
  principal: '10000000',
  repaymentRateBps: 1000,
  totalRepaymentDue: '11000000',
  duration: '86400',
  purpose: 'test loan',
  budget: [{ categoryId: '0x' + '00'.repeat(32), cap: '10000000' }],
  permittedRecipients: ['0x786d491fb520f3d9d9c7e62156c879fe52d6921e'],
  milestoneAmounts: ['10000000'],
  milestoneDescriptions: ['full disbursement'],
  collateralAmount: '0',
  collateralAsset: '0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a',
};

beforeEach(() => {
  vi.mocked(rpc.readContract).mockReset();
  vi.mocked(rpc.getLogs).mockReset();
});

describe('prepareLoanCalldata (V3)', () => {
  it('encodes V3 calldata with the deployed selector and no signing', async () => {
    const result = await prepareLoanCalldata({ ...BASE }, 'V3');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.to.toLowerCase()).toBe('0x253b68c7a2d646561387dc0958a6c176a30a6f8d');
      expect(result.data.calldata.startsWith('0xb5fd236d')).toBe(true);
      expect(result.data.value).toBe('0');
      expect(result.data.abiVersion).toBe('V3-deployed');
      expect('directDisbursement' in result.data).toBe(false);
      const bodyStr = JSON.stringify(result.data);
      expect(bodyStr).not.toContain('privateKey');
      expect(bodyStr).not.toContain('signedTransaction');
      expect(bodyStr).not.toContain('rawTransaction');
    }
    // collateralAmount = 0 skips the on-chain check entirely.
    expect(vi.mocked(rpc.readContract)).not.toHaveBeenCalled();
  });

  it('rejects directDisbursement on V3', async () => {
    const result = await prepareLoanCalldata({ ...BASE, directDisbursement: false }, 'V3');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
      expect(String(result.body['error'])).toMatch(/directDisbursement/);
    }
  });

  it('fails closed on invalid input with details', async () => {
    const result = await prepareLoanCalldata({ ...BASE, agentId: 'abc', repaymentRateBps: 70000 }, 'V3');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(400);
      expect(result.body['error']).toBe('Validation failed');
      const details = (result.body['details'] as string[]).join(' ');
      expect(details).toContain('agentId');
      expect(details).toContain('repaymentRateBps');
    }
  });

  it('returns 422 when collateral is insufficient', async () => {
    vi.mocked(rpc.readContract).mockResolvedValueOnce(14_029_180n); // requiredCollateral
    const result = await prepareLoanCalldata({ ...BASE, collateralAmount: '1000' }, 'V3');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(422);
      expect(result.body['error']).toBe('Insufficient collateral');
    }
  });

  it('returns 502 when the collateral check reverts at RPC level', async () => {
    vi.mocked(rpc.readContract).mockRejectedValueOnce(new Error('boom'));
    const result = await prepareLoanCalldata({ ...BASE, collateralAmount: '1000' }, 'V3');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(502);
      expect(result.body['error']).toBe('RPC error while checking collateral requirement');
    }
  });

  it('returns 422 when the budget sum differs from principal', async () => {
    const result = await prepareLoanCalldata(
      { ...BASE, budget: [{ categoryId: '0x' + '00'.repeat(32), cap: '999' }] },
      'V3',
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(422);
      expect(result.body['error']).toBe('Budget cap sum must equal principal');
    }
  });

  it('returns 422 when milestone amounts differ from principal', async () => {
    const result = await prepareLoanCalldata({ ...BASE, milestoneAmounts: ['999'] }, 'V3');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(422);
      expect(result.body['error']).toBe('Milestone amounts sum must equal principal');
    }
  });
});

describe('prepareLoanCalldata (V4)', () => {
  it('encodes the V4 16-field proposal with the V4 selector', async () => {
    const result = await prepareLoanCalldata({ ...BASE, directDisbursement: true }, 'V4');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.calldata.startsWith('0x1e0af345')).toBe(true);
      expect(result.data.abiVersion).toBe('V4');
      expect(result.data.directDisbursement).toBe(true);
    }
  });

  it('rejects non-boolean directDisbursement in V4 mode', async () => {
    const result = await prepareLoanCalldata({ ...BASE, directDisbursement: 'yes' }, 'V4');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      const details = ((result.body['details'] ?? []) as string[]).join(' ');
      expect(details).toContain('directDisbursement');
    }
  });
});
