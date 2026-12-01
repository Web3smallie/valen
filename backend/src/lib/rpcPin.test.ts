/**
 * Block-pin tests for lib/rpc.readContract: the pin passes through when
 * given, is absent by default (byte-identical legacy behavior), and
 * supplying both tag and number is rejected.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../chain/publicClient.js', () => ({
  publicClient: { readContract: vi.fn() },
}));

import { publicClient } from '../chain/publicClient.js';
import { readContract } from './rpc.js';

const BASE = {
  address: '0x253B68c7a2D646561387Dc0958A6C176a30a6f8d' as `0x${string}`,
  abi: [{ type: 'function', name: 'nextLoanId', inputs: [], outputs: [{ type: 'uint256' }], stateMutability: 'view' }] as const,
  functionName: 'nextLoanId' as const,
};

beforeEach(() => {
  vi.mocked(publicClient.readContract).mockReset();
  vi.mocked(publicClient.readContract).mockResolvedValue(5n as never);
});

describe('readContract block pin', () => {
  it('omits block fields by default (legacy behavior unchanged)', async () => {
    await readContract({ ...BASE });
    const sent = vi.mocked(publicClient.readContract).mock.calls[0]?.[0] as Record<string, unknown>;
    expect('blockTag' in sent).toBe(false);
    expect('blockNumber' in sent).toBe(false);
  });

  it('threads blockNumber through when pinned', async () => {
    await readContract({ ...BASE, blockNumber: 424242n });
    const sent = vi.mocked(publicClient.readContract).mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sent['blockNumber']).toBe(424242n);
  });

  it('threads blockTag through when pinned', async () => {
    await readContract({ ...BASE, blockTag: 'finalized' as const });
    const sent = vi.mocked(publicClient.readContract).mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sent['blockTag']).toBe('finalized');
  });

  it('rejects supplying both tag and number', async () => {
    await expect(readContract({ ...BASE, blockTag: 'finalized' as const, blockNumber: 1n })).rejects.toThrow(
      /mutually exclusive/,
    );
    expect(vi.mocked(publicClient.readContract)).not.toHaveBeenCalled();
  });
});
