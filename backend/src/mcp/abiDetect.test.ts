/**
 * Offline tests for V3/V4 dispatcher detection. No network, no chain.
 *
 * Fixtures (backend/src/mcp/testdata/):
 * - loanRegistryV3.hex: live implementation bytecode, hash-gated below.
 * - loanRegistryV4.hex: reproducible `forge build` output, hash-gated below.
 * - proxy.hex: deployed 212-byte proxy (neither ABI).
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keccak256 } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  AbiDetectionError,
  V3_RUNTIME_HASH,
  V4_RUNTIME_HASH,
  classifyBytecode,
  detectAbi,
} from './abiDetect.js';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'testdata');
const V3 = readFileSync(join(dir, 'loanRegistryV3.hex'), 'utf8').trim();
const V4 = readFileSync(join(dir, 'loanRegistryV4.hex'), 'utf8').trim();
const PROXY = readFileSync(join(dir, 'proxy.hex'), 'utf8').trim();

const IMPL_V3 = '0xd47496361e5c485611718bd06065971691d2ba07';

/** Structurally valid 53-byte solc CBOR tail (a2..solc..0033) for synthetic blobs. */
const VALID_TAIL = `a264697066735822${'00'.repeat(34)}64736f6c63430824000033`;

function reasonOf(task: () => unknown): string {
  try {
    task();
  } catch (error) {
    expect(error).toBeInstanceOf(AbiDetectionError);
    return (error as AbiDetectionError).reason;
  }
  throw new Error('expected AbiDetectionError, got success');
}

describe('runtime hash pins', () => {
  it('V3 fixture hashes to the pinned V3 hash', () => {
    expect(keccak256(V3 as `0x${string}`).toLowerCase()).toBe(V3_RUNTIME_HASH.toLowerCase());
  });

  it('V4 fixture hashes to the pinned V4 hash', () => {
    expect(keccak256(V4 as `0x${string}`).toLowerCase()).toBe(V4_RUNTIME_HASH.toLowerCase());
  });
});

describe('classifyBytecode', () => {
  it('genuine V3 implementation classifies V3', () => {
    expect(classifyBytecode(V3).version).toBe('V3');
  });

  it('genuine V4 implementation classifies V4', () => {
    expect(classifyBytecode(V4).version).toBe('V4');
  });

  it('unreachable decoy selector refuses instead of classifying', () => {
    // V4 dispatch bytes appended where no jump can reach them.
    const decoy = `${V3}631e0af34514`;
    expect(reasonOf(() => classifyBytecode(decoy))).toBe('UNEXPECTED_SELECTOR_BYTES');
  });

  it('selector bytes inside metadata refuse instead of classifying', () => {
    // Replace 4 bytes of the IPFS hash inside the validated 53-byte CBOR
    // tail (tail offset 10, so the trailer structure stays intact).
    const body = V3.slice(2);
    const injected = `0x${body.slice(0, -86)}1e0af345${body.slice(-78)}`;
    expect(reasonOf(() => classifyBytecode(injected))).toBe('UNEXPECTED_SELECTOR_BYTES');
  });

  it('proxy bytecode classifies as neither', () => {
    expect(reasonOf(() => classifyBytecode(PROXY))).toBe('SELECTOR_NOT_DISPATCHED');
  });

  it('empty bytecode refuses', () => {
    expect(reasonOf(() => classifyBytecode('0x'))).toBe('EMPTY_BYTECODE');
  });

  it('both selectors dispatched refuses', () => {
    // Minimal hand-built dispatcher with two reached EQ leaves.
    const both = `0x608060405260043610610032575f3560e01c8063b5fd236d146100525780631e0af345146100625b5b6000355b6000355b${VALID_TAIL}`;
    expect(reasonOf(() => classifyBytecode(both))).toBe('BOTH_DISPATCHED');
  });

  it('incomplete traversal cannot classify: leaf behind a dynamic jump refuses', () => {
    // The V3 selector comparison exists but sits past a computed
    // (non-constant) JUMP, so reachability traversal cannot get there.
    // Pruning must fail closed toward refusal, never toward V3.
    const opaque = `0x60806040526005600302015663b5fd236d145b6000355b${VALID_TAIL}`;
    expect(reasonOf(() => classifyBytecode(opaque))).toBe('UNEXPECTED_SELECTOR_BYTES');
  });

  it('malformed metadata trailer refuses as ambiguous', () => {
    // Valid-looking 00..33 tail anchor with a broken CBOR structure.
    const broken = `${V3.slice(0, -106)}${'ab'.repeat(51)}0033`;
    expect(reasonOf(() => classifyBytecode(broken))).toBe('AMBIGUOUS_METADATA');
  });
});

describe('detectAbi decision', () => {
  it('accepts live V3 state end to end', () => {
    const result = detectAbi({
      codeHex: V3,
      liveImplementation: IMPL_V3,
      manifestImplementation: IMPL_V3,
      manifestVersion: 'V3',
    });
    expect(result.version).toBe('V3');
    expect(result.codeHash.toLowerCase()).toBe(V3_RUNTIME_HASH.toLowerCase());
    expect(result.implementation).toBe(IMPL_V3);
  });

  it('rejects manifest/implementation mismatch', () => {
    expect(
      reasonOf(() =>
        detectAbi({
          codeHex: V3,
          liveImplementation: '0x0000000000000000000000000000000000000001',
          manifestImplementation: IMPL_V3,
          manifestVersion: 'V3',
        }),
      ),
    ).toBe('MANIFEST_MISMATCH');
  });

  it('rejects unknown code hash before dispatcher analysis', () => {
    // Flip one metadata byte: hash changes, dispatcher intact — must still refuse.
    const body = V3.slice(2);
    const mutated = `0x${body.slice(0, -10)}ff${body.slice(-8)}`;
    expect(
      reasonOf(() =>
        detectAbi({
          codeHex: mutated,
          liveImplementation: IMPL_V3,
          manifestImplementation: IMPL_V3,
          manifestVersion: 'V3',
        }),
      ),
    ).toBe('UNKNOWN_CODE_HASH');
  });

  it('rejects manifest version conflicting with proved code', () => {
    expect(
      reasonOf(() =>
        detectAbi({
          codeHex: V3,
          liveImplementation: IMPL_V3,
          manifestImplementation: IMPL_V3,
          manifestVersion: 'V4',
        }),
      ),
    ).toBe('MANIFEST_MISMATCH');
  });
});
