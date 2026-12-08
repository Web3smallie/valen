/**
 * Tests for lib/rpc.multicall: batch mapping plus the smeared-pressure
 * policy (an aggregate-level transport failure surfaces as EVERY entry
 * failing — only that shape is retried, bounded; partial reverts return
 * immediately). Transport is mocked; no network.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../chain/publicClient.js', () => ({
  publicClient: { multicall: vi.fn() },
}));

import { publicClient } from '../chain/publicClient.js';
import { RpcError, multicall } from './rpc.js';

const ENTRY = {
  address: '0x04B22AD06256cFdD32546aCC6c40bFF9C3eFd061' as `0x${string}`,
  abi: [{ type: 'function', name: 'idleLedger', inputs: [], outputs: [{ type: 'uint256' }], stateMutability: 'view' }] as const,
  functionName: 'idleLedger',
};

const rateLimitError = () => new Error('HTTP request failed. Status: 429. Details: rate limit exceeded');
const smeared = () => [
  { status: 'failure', error: rateLimitError() },
  { status: 'failure', error: rateLimitError() },
];

beforeEach(() => {
  vi.mocked(publicClient.multicall).mockReset();
});

describe('multicall', () => {
  it('maps mixed outcomes without retrying partial reverts', async () => {
    vi.mocked(publicClient.multicall).mockResolvedValueOnce([
      { status: 'success', result: 10n },
      { status: 'failure', error: new Error('execution reverted') },
    ] as never);
    const outcomes = await multicall([ENTRY, ENTRY]);
    expect(outcomes).toEqual([
      { status: 'success', result: 10n },
      { status: 'failure', error: expect.any(Error) },
    ]);
    expect(vi.mocked(publicClient.multicall)).toHaveBeenCalledTimes(1);
  });

  it('retries smeared transport pressure, then returns success', async () => {
    vi.mocked(publicClient.multicall)
      .mockResolvedValueOnce(smeared() as never)
      .mockResolvedValueOnce(smeared() as never)
      .mockResolvedValueOnce([
        { status: 'success', result: 10n },
        { status: 'success', result: 0n },
      ] as never);
    const outcomes = await multicall([ENTRY, ENTRY]);
    expect(outcomes.every((o) => o.status === 'success')).toBe(true);
    expect(vi.mocked(publicClient.multicall)).toHaveBeenCalledTimes(3);
  }, 20000);

  it('throws a rate-limiting RpcError after exhausting retries', async () => {
    vi.mocked(publicClient.multicall).mockResolvedValue(smeared() as never);
    await expect(multicall([ENTRY])).rejects.toThrow(RpcError);
    await expect(multicall([ENTRY])).rejects.toThrow(/rate limiting/);
    expect(vi.mocked(publicClient.multicall).mock.calls.length).toBeGreaterThanOrEqual(3);
  }, 30000);

  it('does not retry all-entry genuine reverts', async () => {
    vi.mocked(publicClient.multicall).mockResolvedValueOnce([
      { status: 'failure', error: new Error('execution reverted') },
      { status: 'failure', error: new Error('execution reverted') },
    ] as never);
    const outcomes = await multicall([ENTRY, ENTRY]);
    expect(outcomes.every((o) => o.status === 'failure')).toBe(true);
    expect(vi.mocked(publicClient.multicall)).toHaveBeenCalledTimes(1);
  });

  it('wraps transport throws as RpcError without retrying non-transient errors', async () => {
    vi.mocked(publicClient.multicall).mockRejectedValueOnce(new Error('boom-misc'));
    await expect(multicall([ENTRY])).rejects.toThrow(RpcError);
    expect(vi.mocked(publicClient.multicall)).toHaveBeenCalledTimes(1);
  });

  it('threads blockNumber through to the transport', async () => {
    vi.mocked(publicClient.multicall).mockResolvedValueOnce([{ status: 'success', result: 1n }] as never);
    await multicall([ENTRY], { blockNumber: 424242n });
    const sent = vi.mocked(publicClient.multicall).mock.calls[0]?.[0] as Record<string, unknown>;
    expect(sent['blockNumber']).toBe(424242n);
    expect(sent['allowFailure']).toBe(true);
  });
});
