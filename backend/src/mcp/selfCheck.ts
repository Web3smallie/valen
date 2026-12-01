/**
 * MCP startup self-check. Refuses to start unless:
 * - required manifest pins are present and well-formed,
 * - the RPC serves Arc chain ID 5042002,
 * - the proxy's ERC1967 implementation (read at `finalized`) carries
 *   bytecode whose Phase 1 classification agrees with the manifest,
 * - the finalized block is readable (proves the finality path works).
 *
 * Injectable reader keeps this testable offline; production passes the
 * live finalized reader. Failures throw StartupError with a message
 * suitable for stderr; the entry point exits 1 without listening.
 */
import { getAddress, type Address } from 'viem';
import { detectAbi } from './abiDetect.js';
import { ERC1967_IMPL_SLOT, type ArcFinalityReader } from './chain.js';
import { ABI_VERSION, contracts, manifest } from '../config/contracts.js';
import type { AbiVersion } from '../config/manifest.js';

export const EXPECTED_CHAIN_ID = 5042002;

export class StartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StartupError';
  }
}

export interface SelfCheckResult {
  readonly version: AbiVersion;
  readonly implementation: string;
  readonly codeHash: string;
  readonly chainId: number;
  readonly arcFinalizedBlock: string;
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

function checkPins(): void {
  if (ABI_VERSION !== 'V3' && ABI_VERSION !== 'V4') {
    throw new StartupError(`manifest abiVersion is not V3/V4: ${String(ABI_VERSION)}`);
  }
  const entries = Object.entries(contracts) as Array<[string, string]>;
  if (entries.length === 0) {
    throw new StartupError('manifest carries no contracts');
  }
  for (const [name, address] of entries) {
    if (!ADDRESS_RE.test(address)) {
      throw new StartupError(`manifest contract ${name} is missing or malformed`);
    }
  }
  if (manifest.deployment === undefined || manifest.deployment === '') {
    throw new StartupError('manifest deployment name is missing');
  }
}

export async function runSelfCheck(reader: ArcFinalityReader): Promise<SelfCheckResult> {
  checkPins();

  let chainId: number;
  let finalized: bigint;
  try {
    chainId = await reader.getChainId();
    finalized = await reader.getFinalizedBlockNumber();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new StartupError(`Arc RPC unavailable during startup self-check: ${message.slice(0, 200)}`);
  }
  if (chainId !== EXPECTED_CHAIN_ID) {
    throw new StartupError(`RPC serves chain ${chainId}, expected Arc ${EXPECTED_CHAIN_ID}; refusing to start`);
  }

  let slot: string | undefined;
  try {
    slot = await reader.getStorageAtFinalized(contracts.loanRegistry as Address, ERC1967_IMPL_SLOT);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new StartupError(`cannot read LoanRegistry implementation slot: ${message.slice(0, 200)}`);
  }
  if (slot === undefined) {
    throw new StartupError('LoanRegistry implementation slot returned no data');
  }
  let implementation: string;
  try {
    implementation = getAddress(`0x${slot.slice(-40)}`);
  } catch {
    throw new StartupError('LoanRegistry implementation slot holds no valid address');
  }

  let code: string | undefined;
  try {
    code = await reader.getBytecodeAtFinalized(implementation as Address);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new StartupError(`cannot read implementation bytecode: ${message.slice(0, 200)}`);
  }
  if (code === undefined || code === '0x') {
    throw new StartupError(`no bytecode at implementation ${implementation}`);
  }

  const manifestImplementation = manifest.contracts.loanRegistry.implementation;
  if (manifestImplementation === null) {
    throw new StartupError('manifest records no LoanRegistry implementation address');
  }

  let detected;
  try {
    detected = detectAbi({
      codeHex: code,
      liveImplementation: implementation,
      manifestImplementation,
      manifestVersion: ABI_VERSION,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new StartupError(`ABI detection disagrees with manifest: ${message.slice(0, 300)}`);
  }

  return {
    version: detected.version,
    implementation: detected.implementation,
    codeHash: detected.codeHash,
    chainId,
    arcFinalizedBlock: finalized.toString(),
  };
}
