/**
 * Boundary tests for borrowerTrust.ts: the wrapper forwards to the real
 * `verifyBorrower` and preserves its verdict semantics (including the
 * three-part shape and fail-closed transport behavior). No verification
 * logic lives here; stub transports keep these tests offline.
 */
import { describe, it, expect } from 'vitest';
import type { BorrowerDependencies } from 'valen-verifier';
import { getBorrowerTrust, liveBorrowerDeps } from './borrowerTrust.js';

const INPUT = {
  wallet: '0x786d491Fb520F3D9D9c7e62156C879fe52d6921E',
  publicKey:
    '0x0cc033e6dbe939d0ae9d70c14c288d74a07055ed80f19d2d1cf2c5993c5fec04abba511215a06001bd9e9686fc2c8d09b15e4540f2cce34b2ed3a8e0e633e065',
};

function failingDeps(): BorrowerDependencies {
  return {
    concordium: {
      endpoint: 'stub',
      getFinalizedBlock: async () => {
        throw new Error('transport down');
      },
    },
    arc: {
      endpoint: 'stub',
      getChainId: async () => 5042002,
      getFinalizedBlockNumber: async () => {
        throw new Error('transport down');
      },
    },
  } as unknown as BorrowerDependencies;
}

describe('getBorrowerTrust', () => {
  it('returns a fail-closed verdict (never throws) when transports fail', async () => {
    const verdict = await getBorrowerTrust(INPUT, failingDeps(), { includeCrossCheck: false });
    expect(verdict.verifiedBorrower).toBe(false);
    expect(verdict.identity).toBeDefined();
    expect(verdict.valenAgent).toBeDefined();
    expect(verdict.recipientApproval).toBeDefined();
    expect(verdict.concordiumCrossCheck).toBeNull();
    expect(verdict.nextSteps.length).toBeGreaterThan(0);
  });

  it('fails closed with a structured verdict for malformed input', async () => {
    // The verifier converts input errors to FAIL rows rather than throwing.
    const verdict = await getBorrowerTrust({ wallet: 'not-an-address', publicKey: '0x' }, failingDeps(), {
      includeCrossCheck: false,
    });
    expect(verdict.verifiedBorrower).toBe(false);
    expect(verdict.identity.verdict).toBe('FAIL');
  });

  it('attaches the hosted cross-check via injected fetch without changing the verdict', async () => {
    const mcpFetch = (async () => ({
      status: 200,
      headers: new Headers({}),
      text: async () =>
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'x',
          result: { content: [{ type: 'text', text: 'null' }], isError: false },
        }),
    })) as unknown as typeof fetch;
    const verdict = await getBorrowerTrust(INPUT, failingDeps(), { mcpFetch });
    expect(verdict.verifiedBorrower).toBe(false);
    expect(verdict.concordiumCrossCheck).not.toBeNull();
    expect(verdict.concordiumCrossCheck?.status).toBe('partial');
    expect(verdict.concordiumCrossCheck?.notBlockPinned).toBe(true);
  });
});

describe('liveBorrowerDeps', () => {
  it('constructs live transports without network activity', () => {
    const deps = liveBorrowerDeps();
    expect(deps.concordium.endpoint).toContain('concordium.com');
    expect(deps.arc.endpoint).toContain('arc.io');
  });
});
