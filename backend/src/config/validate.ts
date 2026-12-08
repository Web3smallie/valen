/**
 * Startup deployment validation — proves the manifest describes the
 * chain the RPC actually serves, before the server accepts traffic.
 *
 * Fail-closed: any mismatch or unreachable RPC exits the process with
 * a message naming the variable, expected and actual values, and the
 * remediation. Transport failures (rate limits, blips) retry per call
 * with backoff, then report distinctly from invalid configuration —
 * retrying the failed call only, never the whole run. The boot entry
 * additionally retries the whole run on transport failure
 * (validateDeploymentWithRetry: 3 attempts, 10s apart) before the
 * process exits closed.
 *
 * Cost: ~47 sequential read-only RPC calls, ~20-25s with pacing
 * (400ms between calls keeps boot under the rate limit; parallel
 * batches were both slower and limit-tripping, so calls stay
 * sequential and spaced).
 */
import { parseAbi, type Abi, type Address } from "viem";
import { ConfigError, type Manifest } from "./manifest.js";

export class RpcUnavailableError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "RpcUnavailableError";
  }
}

/** Minimal RPC surface validation needs — satisfied by viem's publicClient. */
export interface ValidationRpc {
  getChainId(): Promise<number>;
  getBytecode(args: { address: Address }): Promise<string | undefined>;
  getStorageAt(args: { address: Address; slot: string }): Promise<string>;
  readContract(args: {
    address: Address;
    abi: Abi;
    functionName: string;
    args?: readonly unknown[];
  }): Promise<unknown>;
  /**
   * One batched read for many independent getters (Multicall3 under the
   * hood in production). Returns one outcome per entry, in order; a
   * per-entry failure degrades to ok:false, while transport errors throw.
   */
  batchRead(
    calls: ReadonlyArray<{
      address: Address;
      abi: Abi;
      functionName: string;
      args?: readonly unknown[];
    }>
  ): Promise<Array<{ ok: boolean; value?: unknown }>>;
}

export interface ValidationReport {
  deployment: string;
  chainId: number;
  checks: number;
}

const CALL_TIMEOUT_MS = 10_000;
/** Per-call backoff on transport errors: 3 attempts, then RpcUnavailableError. */
const RETRY_DELAYS_MS = [1000, 2500];
/**
 * Pacing between validation reads. The public testnet RPC rate-limits
 * burst traffic (HTTP 429); spacing the ~47 boot checks keeps validation
 * under the limit instead of tripping it. Overridable for tests (0) or
 * stricter endpoints via VALEN_VALIDATE_PACING_MS.
 */
function pacingMs(): number {
  const raw = process.env.VALEN_VALIDATE_PACING_MS;
  if (raw !== undefined && raw !== "") {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  }
  return 400;
}

const ERC1967_IMPL_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";

const ZERO_SLOT = "0x" + "00".repeat(32);

const WIRING_ABI = parseAbi([
  "function owner() view returns (address)",
  "function vault() view returns (address)",
  "function router() view returns (address)",
  "function agentRegistry() view returns (address)",
  "function collateralVault() view returns (address)",
  "function underwriterPool() view returns (address)",
  "function recipientRegistry() view returns (address)",
  "function reservePool() view returns (address)",
  "function registry() view returns (address)",
  "function liquidityPool() view returns (address)",
  "function loanVault() view returns (address)",
  "function loanRegistry() view returns (address)",
  "function creditRegistry() view returns (address)",
  "function decimals() view returns (uint8)",
  "function getDirectDisbursement(uint256 loanId) view returns (bool)",
]);

function isTransportError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return /timeout|timed out|fetch failed|failed to fetch|ECONN|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|429|rate limit|network error/i.test(
    msg
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export async function validateDeployment(
  rpc: ValidationRpc,
  manifest: Manifest
): Promise<ValidationReport> {
  {
    let checks = 0;
    const c = manifest.contracts;

    const call = async <T>(what: string, make: () => Promise<T>): Promise<T> => {
      for (let attempt = 0; ; attempt += 1) {
        const pacing = pacingMs();
        if (pacing > 0) {
          await sleep(pacing);
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            make(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error(`timed out after ${CALL_TIMEOUT_MS}ms: ${what}`)),
                CALL_TIMEOUT_MS
              );
            }),
          ]);
        } catch (err: unknown) {
          if (isTransportError(err) && attempt < RETRY_DELAYS_MS.length) {
            await sleep(RETRY_DELAYS_MS[attempt] as number);
            continue;
          }
          if (isTransportError(err)) {
            const detail = err instanceof Error ? err.message : String(err);
            throw new RpcUnavailableError(
              `RPC unavailable during ${what}: ${detail}. ` +
                `Check ARC_TESTNET_RPC_URL and retry.`
            );
          }
          throw err;
        } finally {
          clearTimeout(timer);
        }
      }
    };

    const config = (msg: string): never => {
      throw new ConfigError(msg);
    };

    // 1. The RPC must serve the manifest's chain.
    const chainId = await call("eth_chainId", () => rpc.getChainId());
    checks += 1;
    if (chainId !== manifest.chainId) {
      config(
        `Chain id mismatch: RPC reports ${chainId} but manifest ` +
          `"${manifest.deployment}" expects ${manifest.chainId}. ` +
          `Check ARC_TESTNET_RPC_URL and DEPLOYMENT.`
      );
    }

    // 2. Every address must host contract code.
    const coded: Array<[string, Address]> = [
      ...Object.entries(c).map(([k, v]) => [k, v.address] as [string, Address]),
      ["tokens.usdc", manifest.tokens.usdc.address],
      ["tokens.eurc", manifest.tokens.eurc.address],
    ];
    for (const [key, address] of coded) {
      const code = await call(`getCode ${key}`, () => rpc.getBytecode({ address }));
      checks += 1;
      if (!code || code === "0x") {
        config(
          `No contract code at ${key} (${address}) on chain ${chainId}. ` +
            `The manifest deployment "${manifest.deployment}" does not match the RPC network.`
        );
      }
    }

    // 3. Every proxy must point at its recorded implementation.
    for (const [key, entry] of Object.entries(c)) {
      if (!entry.proxy) continue;
      const slot = await call(`ERC1967 slot ${key}`, () =>
        rpc.getStorageAt({ address: entry.address, slot: ERC1967_IMPL_SLOT })
      );
      checks += 1;
      if (!slot || slot.toLowerCase() === ZERO_SLOT) {
        config(
          `${key} at ${entry.address} has no ERC1967 implementation — ` +
            `the manifest expects a proxy. Is this an implementation address? ` +
            `Check deployments/${manifest.deployment}.json.`
        );
      }
      const onChain = `0x${slot.slice(-40)}`;
      const expected = entry.implementation as string;
      if (!sameAddress(onChain, expected)) {
        config(
          `${key} implementation drift: on-chain ${onChain} != manifest ${expected}. ` +
            `If a UUPS upgrade occurred, verify it and update ` +
            `deployments/${manifest.deployment}.json.`
        );
      }
    }

    // 4. Wiring must form one coherent deployment.
    const links: Array<{
      label: string;
      address: Address;
      getter: string;
      expected: string;
    }> = [
      { label: "loanRegistry.owner", address: c.loanRegistry.address, getter: "owner", expected: manifest.deployer },
      { label: "loanRegistry.vault", address: c.loanRegistry.address, getter: "vault", expected: c.loanVault.address },
      { label: "loanRegistry.router", address: c.loanRegistry.address, getter: "router", expected: c.revenueRouter.address },
      { label: "loanRegistry.agentRegistry", address: c.loanRegistry.address, getter: "agentRegistry", expected: c.agentRegistry.address },
      { label: "loanRegistry.collateralVault", address: c.loanRegistry.address, getter: "collateralVault", expected: c.collateralVault.address },
      { label: "loanRegistry.underwriterPool", address: c.loanRegistry.address, getter: "underwriterPool", expected: c.underwriterPool.address },
      { label: "loanRegistry.recipientRegistry", address: c.loanRegistry.address, getter: "recipientRegistry", expected: c.recipientRegistry.address },
      { label: "loanRegistry.reservePool", address: c.loanRegistry.address, getter: "reservePool", expected: c.reservePool.address },
      { label: "loanVault.registry", address: c.loanVault.address, getter: "registry", expected: c.loanRegistry.address },
      { label: "loanVault.liquidityPool", address: c.loanVault.address, getter: "liquidityPool", expected: c.liquidityPool.address },
      { label: "liquidityPool.loanVault", address: c.liquidityPool.address, getter: "loanVault", expected: c.loanVault.address },
      { label: "liquidityPool.loanRegistry", address: c.liquidityPool.address, getter: "loanRegistry", expected: c.loanRegistry.address },
      { label: "revenueRouter.registry", address: c.revenueRouter.address, getter: "registry", expected: c.loanRegistry.address },
      { label: "revenueRouter.creditRegistry", address: c.revenueRouter.address, getter: "creditRegistry", expected: c.creditRegistry.address },
      { label: "revenueRouter.reservePool", address: c.revenueRouter.address, getter: "reservePool", expected: c.reservePool.address },
      { label: "revenueRouter.agentRegistry", address: c.revenueRouter.address, getter: "agentRegistry", expected: c.agentRegistry.address },
      { label: "activityAttester.agentRegistry", address: c.activityAttester.address, getter: "agentRegistry", expected: c.agentRegistry.address },
      { label: "activityAttester.creditRegistry", address: c.activityAttester.address, getter: "creditRegistry", expected: c.creditRegistry.address },
      { label: "collateralVault.registry", address: c.collateralVault.address, getter: "registry", expected: c.loanRegistry.address },
    ];
    // All 21 wiring getters go out as ONE batched request: same checks,
    // a fraction of the rate-limit budget.
    const batched = await call("wiring batch", () =>
      rpc.batchRead(
        links.map((link) => ({
          address: link.address,
          abi: WIRING_ABI,
          functionName: link.getter,
        }))
      )
    );
    for (const [index, link] of links.entries()) {
      const outcome = batched[index];
      if (outcome === undefined || !outcome.ok) {
        config(
          `${link.label} read failed on ${link.address}. ` +
            `Is the wrong contract deployed at this address?`
        );
      }
      checks += 1;
      const actual: unknown = outcome.value;
      if (typeof actual !== "string" || !sameAddress(actual, link.expected)) {
        config(
          `Wiring mismatch at ${link.label}: on-chain ${String(actual)} != ` +
            `manifest ${link.expected}. The configured contracts belong to different deployments.`
        );
      }
    }

    // 5. EURC identity: on-chain decimals must match the manifest.
    const decimals = (await call("eurc.decimals", () =>
      rpc.readContract({
        address: manifest.tokens.eurc.address,
        abi: WIRING_ABI,
        functionName: "decimals",
      })
    )) as number;
    checks += 1;
    if (Number(decimals) !== manifest.tokens.eurc.decimals) {
      config(
        `EURC decimals mismatch: on-chain ${String(decimals)} != ` +
          `manifest ${manifest.tokens.eurc.decimals} at ${manifest.tokens.eurc.address}.`
      );
    }

    // 6. ABI probe: getDirectDisbursement exists only on V4.
    let probeOk = false;
    try {
      await call("abi probe getDirectDisbursement", () =>
        rpc.readContract({
          address: c.loanRegistry.address,
          abi: WIRING_ABI,
          functionName: "getDirectDisbursement",
          args: [0n],
        })
      );
      probeOk = true;
    } catch (err: unknown) {
      if (err instanceof RpcUnavailableError) throw err;
      probeOk = false;
    }
    checks += 1;
    if (manifest.abiVersion === "V3" && probeOk) {
      config(
        `Manifest abiVersion is V3 but ${c.loanRegistry.address} exposes ` +
          `getDirectDisbursement — a V4 upgrade occurred. Verify it and set ` +
          `abiVersion to "V4" in deployments/${manifest.deployment}.json.`
      );
    }
    if (manifest.abiVersion === "V4" && !probeOk) {
      config(
        `Manifest abiVersion is V4 but ${c.loanRegistry.address} has no ` +
          `getDirectDisbursement — the V4 upgrade is not active. Set abiVersion ` +
          `back to "V3" in deployments/${manifest.deployment}.json.`
      );
    }

    return { deployment: manifest.deployment, chainId, checks };
  }
}

/** Whole-run validation attempts at boot: ride out a startup blip, then fail closed. */
export const STARTUP_VALIDATE_ATTEMPTS = 3;
/** Delay between whole-run validation attempts. */
export const STARTUP_VALIDATE_RETRY_DELAY_MS = 10_000;

export interface ValidateRetryOptions {
  readonly attempts?: number;
  readonly delayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onRetry?: (attempt: number, attempts: number, error: unknown) => void;
}

/**
 * Run validateDeployment with whole-run retries on transport failure.
 * RpcUnavailableError (rate limits, blips) retries up to `attempts` times with `delayMs` between runs; anything else
 * (configuration mismatches) fails fast with no retry, matching the
 * per-call policy inside validateDeployment. Still fail-closed: when
 * every attempt fails, the last error propagates to the caller.
 */
export async function validateDeploymentWithRetry(
  rpc: ValidationRpc,
  manifest: Manifest,
  options: ValidateRetryOptions = {}
): Promise<ValidationReport> {
  const attempts = Math.max(1, options.attempts ?? STARTUP_VALIDATE_ATTEMPTS);
  const delayMs = options.delayMs ?? STARTUP_VALIDATE_RETRY_DELAY_MS;
  const sleepFn = options.sleep ?? sleep;
  let lastError: unknown = undefined;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await validateDeployment(rpc, manifest);
    } catch (error: unknown) {
      lastError = error;
      if (!(error instanceof RpcUnavailableError) || attempt === attempts) throw error;
      options.onRetry?.(attempt, attempts, error);
      await sleepFn(delayMs);
    }
  }
  throw lastError;
}
