/**
 * MCP startup self-check. Refuses to start unless:
 * - required manifest pins are present and well-formed,
 * - the RPC serves Arc chain ID 5042002,
 * - the proxy's ERC1967 implementation (read at `finalized`) carries
 *   bytecode whose Phase 1 classification agrees with the manifest,
 * - the finalized block is readable (proves the finality path works).
 *
 * Injectable reader keeps this testable offline; production passes the
 * live finalized reader. Each RPC read retries twice on transport
 * failure (1s, 2s backoff) so a sub-minute network blip does not kill
 * startup; semantic refusals (wrong chain, ABI mismatch) still fail
 * fast with no retry. Failures throw StartupError with a message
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

/**
 * Render an RPC failure with its full `cause` chain for stderr (bounded).
 * viem wraps the OS-level reason several layers deep (`HttpRequestError`
 * -> `TypeError: fetch failed` -> `AggregateError` with one entry per
 * attempted IP in `errors[]`); the top message alone cannot diagnose an
 * outage, so the startup log carries the whole chain. Pure formatting:
 * no retries, no behavior change, callers still throw StartupError.
 * Errors without a cause render exactly as before.
 */
export function formatRpcFailure(error: unknown, maxLength = 900): string {
  const top = error instanceof Error ? error.message : String(error);
  const parts: string[] = [];
  const seen = new Set<unknown>();
  // Breadth-first over `cause` links AND `AggregateError.errors[]` entries:
  // Undici reports one entry per attempted IP (IPv6 + IPv4) in `errors`,
  // which a cause-only walk would silently drop.
  const queue: Array<{ value: unknown; prefix: string }> =
    error instanceof Error && error.cause !== undefined && error.cause !== null
      ? [{ value: error.cause, prefix: '' }]
      : [];
  while (queue.length > 0 && parts.length < 8) {
    const next = queue.shift();
    if (next === undefined || seen.has(next.value)) {
      continue;
    }
    seen.add(next.value);
    if (next.value instanceof Error) {
      const code = (next.value as { code?: unknown }).code;
      const tag =
        typeof code === 'string' && code.length > 0
          ? `${next.value.name} [${code}]`
          : next.value.name;
      parts.push(`${next.prefix}${tag}: ${next.value.message}`);
      const sub = next.value as { errors?: unknown; cause?: unknown };
      if (Array.isArray(sub.errors) && sub.errors.length > 0) {
        sub.errors.forEach((entry, index) => {
          queue.push({ value: entry, prefix: `${next.prefix}[${index}] ` });
        });
      }
      if (sub.cause !== undefined && sub.cause !== null) {
        queue.push({ value: sub.cause, prefix: next.prefix });
      }
    } else {
      parts.push(`${next.prefix}${String(next.value)}`);
    }
  }
  const detail = parts.length > 0 ? `${top} | caused by: ${parts.join(' <- ')}` : top;
  return detail.slice(0, maxLength);
}

export interface SelfCheckResult {
  readonly version: AbiVersion;
  readonly implementation: string;
  readonly codeHash: string;
  readonly chainId: number;
  readonly arcFinalizedBlock: string;
}

/**
 * Backoff between self-check RPC attempts: two delays means three
 * attempts total per read. Constant on purpose — the MCP server reads
 * no tuning variables from the environment (see env.ts allowlist).
 */
export const SELF_CHECK_RETRY_DELAYS_MS: readonly number[] = [1000, 2000];

export interface SelfCheckOptions {
  /**
   * Override the backoff delays. Attempts per read equal
   * `retryDelaysMs.length + 1`; tests pass tiny values to stay fast.
   */
  readonly retryDelaysMs?: readonly number[];
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Retry a single RPC read on transport failure; callers map errors. */
async function readWithRetry<T>(task: () => Promise<T>, delays: readonly number[]): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      if (attempt >= delays.length) {
        throw error;
      }
      const wait = delays[attempt] ?? 0;
      if (wait > 0) {
        await sleep(wait);
      }
    }
  }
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

export async function runSelfCheck(
  reader: ArcFinalityReader,
  options: SelfCheckOptions = {},
): Promise<SelfCheckResult> {
  checkPins();
  const delays = options.retryDelaysMs ?? SELF_CHECK_RETRY_DELAYS_MS;

  let chainId: number;
  let finalized: bigint;
  try {
    chainId = await readWithRetry(() => reader.getChainId(), delays);
    finalized = await readWithRetry(() => reader.getFinalizedBlockNumber(), delays);
  } catch (error) {
    throw new StartupError(`Arc RPC unavailable during startup self-check: ${formatRpcFailure(error)}`);
  }
  if (chainId !== EXPECTED_CHAIN_ID) {
    throw new StartupError(`RPC serves chain ${chainId}, expected Arc ${EXPECTED_CHAIN_ID}; refusing to start`);
  }

  let slot: string | undefined;
  try {
    slot = await readWithRetry(
      () => reader.getStorageAtFinalized(contracts.loanRegistry as Address, ERC1967_IMPL_SLOT),
      delays,
    );
  } catch (error) {
    throw new StartupError(
      `cannot read LoanRegistry implementation slot: ${formatRpcFailure(error)}`,
    );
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
    code = await readWithRetry(() => reader.getBytecodeAtFinalized(implementation as Address), delays);
  } catch (error) {
    throw new StartupError(`cannot read implementation bytecode: ${formatRpcFailure(error)}`);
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
