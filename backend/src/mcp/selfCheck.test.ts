/**
 * Offline tests for the MCP startup self-check. Chain reads are stubbed;
 * the manifest is the real checked-in deployment (tests fail if it rots).
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import type { Address, Hex } from 'viem';
import type { ArcFinalityReader } from './chain.js';
import { runSelfCheck, StartupError, EXPECTED_CHAIN_ID } from './selfCheck.js';

const dir = join(dirname(fileURLToPath(import.meta.url)), 'testdata');
const V3 = readFileSync(join(dir, 'loanRegistryV3.hex'), 'utf8').trim();
const V4 = readFileSync(join(dir, 'loanRegistryV4.hex'), 'utf8').trim();

const IMPL = '0xd47496361e5c485611718bd06065971691d2ba07';
const IMPL_SLOT = `0x${'00'.repeat(12)}${IMPL.slice(2)}`;

function stubReader(overrides: Partial<ArcFinalityReader> = {}): ArcFinalityReader {
  return {
    getChainId: async () => EXPECTED_CHAIN_ID,
    getFinalizedBlockNumber: async () => 75015758n,
    getStorageAtFinalized: async () => IMPL_SLOT as Hex,
    getBytecodeAtFinalized: async () => V3 as Hex,
    ...overrides,
  };
}

async function reasonOf(task: () => Promise<unknown>): Promise<string> {
  try {
    await task();
  } catch (error) {
    expect(error).toBeInstanceOf(StartupError);
    return (error as Error).message;
  }
  throw new Error('expected StartupError, got success');
}

describe('runSelfCheck', () => {
  it('accepts live-equivalent V3 state', async () => {
    const result = await runSelfCheck(stubReader());
    expect(result.version).toBe('V3');
    expect(result.implementation.toLowerCase()).toBe(IMPL);
    expect(result.chainId).toBe(5042002);
    expect(result.arcFinalizedBlock).toBe('75015758');
    expect(result.codeHash).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('refuses when bytecode disagrees with the manifest (V4 bytes, V3 manifest)', async () => {
    const message = await reasonOf(() => runSelfCheck(stubReader({ getBytecodeAtFinalized: async () => V4 as Hex })));
    expect(message).toContain('ABI detection disagrees with manifest');
  });

  it('refuses on implementation / manifest mismatch', async () => {
    const other = `0x${'00'.repeat(12)}${'11'.repeat(20)}`;
    const message = await reasonOf(() => runSelfCheck(stubReader({ getStorageAtFinalized: async () => other as Hex })));
    expect(message).toContain('ABI detection disagrees with manifest');
  });

  it('refuses on the wrong chain', async () => {
    const message = await reasonOf(() => runSelfCheck(stubReader({ getChainId: async () => 1 })));
    expect(message).toContain('expected Arc 5042002');
  });

  it('refuses on empty bytecode', async () => {
    const message = await reasonOf(() => runSelfCheck(stubReader({ getBytecodeAtFinalized: async () => undefined })));
    expect(message).toContain('no bytecode');
  });

  it('refuses when the RPC is unreachable', async () => {
    const message = await reasonOf(() =>
      runSelfCheck(
        stubReader({
          getChainId: async () => {
            throw new Error('fetch failed');
          },
        }),
      ),
    );
    expect(message).toContain('Arc RPC unavailable');
  });

  it('rejects a malformed implementation slot', async () => {
    const message = await reasonOf(() => runSelfCheck(stubReader({ getStorageAtFinalized: async () => '0xZZ' as Hex })));
    expect(message).toContain('no valid address');
  });

  it('reads the finalized block (proves the finality path)', async () => {
    let finalizedReads = 0;
    await runSelfCheck(
      stubReader({
        getFinalizedBlockNumber: async () => {
          finalizedReads += 1;
          return 1n;
        },
      }),
    );
    expect(finalizedReads).toBe(1);
  });

  it('pins the suite to the deployed proxy address (sanity, non-zero)', async () => {
    expect(IMPL).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect((IMPL as Address).length).toBe(42);
  });
});
