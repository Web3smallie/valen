/**
 * Export-surface assertion: the installed valen-verifier dependency must
 * expose the borrower-verification surface the MCP server will consume.
 * Runs inside the backend suite, which the pretest integrity gate guards,
 * so a stale or broken install fails before these assertions run.
 */
import { describe, expect, it } from 'vitest';
import {
  BorrowerInputError,
  normalizeBorrowerKey,
  normalizeWallet,
  verifyBorrower,
  type BorrowerRunInput,
  type BorrowerVerdict,
} from 'valen-verifier';
import { verifyBorrower as deepVerifyBorrower } from 'valen-verifier/borrower/verifyBorrower';

describe('valen-verifier dependency surface', () => {
  it('exposes verifyBorrower from the package root', () => {
    expect(typeof verifyBorrower).toBe('function');
  });

  it('exposes the input-normalization and error surface', () => {
    expect(typeof normalizeBorrowerKey).toBe('function');
    expect(typeof normalizeWallet).toBe('function');
    expect(typeof BorrowerInputError).toBe('function');
  });

  it('resolves the documented borrower subpath to the same function', () => {
    expect(deepVerifyBorrower).toBe(verifyBorrower);
  });

  it('carries working TypeScript declarations', () => {
    // Compile-time assertion: these types must exist in the shipped .d.ts.
    const input: BorrowerRunInput = { wallet: '0x0000000000000000000000000000000000000000', publicKey: '0x' };
    expect(input.wallet).toContain('0x');
    const verdict: Pick<BorrowerVerdict, 'verifiedBorrower'> = { verifiedBorrower: false };
    expect(verdict.verifiedBorrower).toBe(false);
  });
});
