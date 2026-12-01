/**
 * Concordium hosted-MCP cross-check for borrower trust. Compares the
 * authoritative local `verifyBorrower` verdict against Concordium's
 * hosted registry reads (check_badge, owner_of_key,
 * agent_by_external_reference).
 *
 * Execution model (non-blocking):
 * - `startHostedReads` validates caller input, then fires the two
 *   key-derived hosted calls immediately so they run in parallel with
 *   local verification. Malformed input fires zero requests.
 * - `finishCrossCheck` fires check_badge (badge from the local
 *   tokenId), then races assembly against a short grace period. Slow
 *   hosted reads yield `status: "pending"` — explicitly not a
 *   failure — and late results land in the bounded cache for the next
 *   identical request to retrieve.
 *
 * The hosted service is evidence only: this module can add an
 * `agreement: false` flag, never change `verifiedBorrower`, and never
 * throw for hosted problems. Every field compared is listed with its
 * local value, hosted value, and match result; a bare successful tool
 * response is not agreement.
 */
import {
  BORROWER_RUN,
  encodeBadgeShortForm,
  normalizeBorrowerKey,
  normalizeWallet,
  type BorrowerRunInput,
  type BorrowerVerdict,
} from 'valen-verifier';
import {
  readAgentByExtRef,
  readCheckBadge,
  readOwnerOfKey,
  type CheckedBadge,
  type ExtRefAgent,
  type HostedCallResult,
  type KeyOwner,
} from '../../mcp/concordiumMcp.js';

export const NOT_BLOCK_PINNED_NOTICE =
  'Hosted Concordium MCP reads are not block-pinned: responses carry no block height or finality marker.';
export const LAG_WARNING =
  'Brief disagreements immediately after registration, revocation, or metadata updates may reflect hosted indexing or synchronization lag.';
export const PENDING_NOTICE =
  'Cross-check pending: hosted reads are still running. This is not a failure; re-run the tool to retrieve completed results.';

/** Grace period to assemble the cross-check after local verification. Never increased. */
export const CROSS_CHECK_GRACE_MS = 1500;

/** Completed cross-check entries expire after 60 s. Documented, short. */
export const CROSS_CHECK_CACHE_TTL_MS = 60000;

/** Upper bound on cached borrowers; oldest entries evict first. */
export const CROSS_CHECK_CACHE_MAX_ENTRIES = 100;

export interface FieldComparison {
  readonly field: 'tokenId' | 'ownerAccount' | 'statusActive' | 'metadataHash';
  readonly local: string | null;
  readonly hosted: string | null;
  readonly match: boolean;
}

/** A hosted call still running when the grace period expired. */
export interface PendingCall {
  readonly status: 'pending';
}

export type SettledCall<T> = HostedCallResult<T> | PendingCall;

export interface CrossCheckCalls {
  readonly checkBadge: SettledCall<CheckedBadge>;
  readonly ownerOfKey: SettledCall<KeyOwner>;
  readonly agentByExtRef: SettledCall<ExtRefAgent>;
}

export interface ConcordiumCrossCheck {
  /**
   * compared: all three calls settled; partial: some skipped, none
   * failed; unavailable: any failed; pending: still running at grace
   * expiry (not a failure; re-run to retrieve).
   */
  readonly status: 'compared' | 'partial' | 'unavailable' | 'pending';
  /** True only when every compared field matches and no call failed or pends. */
  readonly agreement: boolean;
  readonly readAt: string;
  readonly notBlockPinned: true;
  readonly lagWarning: string;
  /** Present only while pending. */
  readonly pendingNotice: string | null;
  /** Names of calls still running (empty unless pending). */
  readonly pendingCalls: readonly string[];
  /** True when the hosted data came from the retrieval cache. */
  readonly fromCache: boolean;
  readonly calls: CrossCheckCalls;
  readonly comparisons: readonly FieldComparison[];
}

export interface CrossCheckOptions {
  readonly fetchFn?: typeof fetch;
  /** Explicit cache (tests, callers). Defaults to the shared singleton. */
  readonly cache?: CrossCheckCache;
}

export interface CrossCheckCacheConfig {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
}

interface CompletedEntry {
  readonly calls: SettledTriple;
  readonly storedAt: number;
}

interface InflightTriple {
  readonly ownerOfKey: Promise<HostedCallResult<KeyOwner>>;
  readonly agentByExtRef: Promise<HostedCallResult<ExtRefAgent>>;
}

/**
 * Bounded in-memory store for completed hosted reads, keyed by
 * borrower identity (`wallet:publicKey`, both normalized, non-secret).
 * Also deduplicates in-flight requests so concurrent identical
 * borrowers share one set of hosted calls. Only fully settled triples
 * are stored; nothing pending, expired, or partial is ever served.
 */
export class CrossCheckCache {
  private readonly completed = new Map<string, CompletedEntry>();
  private readonly inflightTriples = new Map<string, InflightTriple>();
  private readonly inflightBadges = new Map<string, Promise<HostedCallResult<CheckedBadge>>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(config: CrossCheckCacheConfig = {}) {
    this.ttlMs = config.ttlMs ?? CROSS_CHECK_CACHE_TTL_MS;
    this.maxEntries = config.maxEntries ?? CROSS_CHECK_CACHE_MAX_ENTRIES;
    this.now = config.now ?? Date.now;
  }

  static cacheKey(wallet: string, normalizedKey: string): string {
    return `${wallet}:${normalizedKey}`;
  }

  /** Fresh completed entry, or null (missing, expired, or evicted). */
  getFreshCalls(cacheKey: string): SettledTriple | null {
    const entry = this.completed.get(cacheKey);
    if (entry === undefined) {
      return null;
    }
    if (this.now() - entry.storedAt >= this.ttlMs) {
      this.completed.delete(cacheKey);
      return null;
    }
    return entry.calls;
  }

  /** Store a fully settled triple, evicting oldest entries past the cap. */
  storeCompleted(cacheKey: string, calls: SettledTriple): void {
    this.completed.delete(cacheKey);
    this.completed.set(cacheKey, { calls, storedAt: this.now() });
    while (this.completed.size > this.maxEntries) {
      const oldest = this.completed.keys().next().value as string | undefined;
      if (oldest === undefined) {
        break;
      }
      this.completed.delete(oldest);
    }
  }

  /** Attach to the running triple for this borrower, or start and register one. */
  getOrStartTriple(cacheKey: string, starter: () => InflightTriple): InflightTriple {
    const existing = this.inflightTriples.get(cacheKey);
    if (existing !== undefined) {
      return existing;
    }
    const triple = starter();
    this.inflightTriples.set(cacheKey, triple);
    void Promise.allSettled([triple.ownerOfKey, triple.agentByExtRef]).then(() => {
      if (this.inflightTriples.get(cacheKey) === triple) {
        this.inflightTriples.delete(cacheKey);
      }
    });
    return triple;
  }

  /** Attach to a running badge check, or start and register one. */
  getOrStartBadge(
    badge: string,
    starter: () => Promise<HostedCallResult<CheckedBadge>>,
  ): Promise<HostedCallResult<CheckedBadge>> {
    const existing = this.inflightBadges.get(badge);
    if (existing !== undefined) {
      return existing;
    }
    const pending = starter();
    this.inflightBadges.set(badge, pending);
    void pending.then(
      () => {
        if (this.inflightBadges.get(badge) === pending) {
          this.inflightBadges.delete(badge);
        }
      },
      () => {
        if (this.inflightBadges.get(badge) === pending) {
          this.inflightBadges.delete(badge);
        }
      },
    );
    return pending;
  }

  /** Completed-entry count (tests, introspection). */
  completedSize(): number {
    return this.completed.size;
  }
}

let defaultCache: CrossCheckCache | null = null;

function sharedCache(): CrossCheckCache {
  if (defaultCache === null) {
    defaultCache = new CrossCheckCache();
  }
  return defaultCache;
}

export function createCrossCheckCache(config: CrossCheckCacheConfig = {}): CrossCheckCache {
  return new CrossCheckCache(config);
}

export type StartedHostedReads =
  | { readonly kind: 'invalid' }
  | { readonly kind: 'cached'; readonly cacheKey: string; readonly calls: SettledTriple }
  | {
      readonly kind: 'started';
      readonly cacheKey: string;
      readonly ownerOfKey: Promise<HostedCallResult<KeyOwner>>;
      readonly agentByExtRef: Promise<HostedCallResult<ExtRefAgent>>;
    };

/** Extract the local agent status from B5 evidence rows (`status=Active ...`). */
function localAgentStatus(verdict: BorrowerVerdict): string | null {
  for (const check of verdict.identity.checks ?? []) {
    for (const row of check.rows ?? []) {
      const match = /^status=(Active|Revoked)\b/.exec(row.raw ?? '');
      if (match !== null) {
        return match[1] as string;
      }
    }
  }
  return null;
}

function normalizeId(value: string | null): string | null {
  if (value === null || !/^[0-9]+$/.test(value)) {
    return value;
  }
  return value.replace(/^0+(?=[0-9])/, '');
}

function compare(field: FieldComparison['field'], local: string | null, hosted: string | null): FieldComparison {
  return { field, local, hosted, match: local === hosted };
}

function keyShape(normalizedKey: string) {
  return {
    namespace: BORROWER_RUN.concordium.namespace,
    keyType: BORROWER_RUN.concordium.keyType,
    publicKeyHex: normalizedKey,
  };
}

function deriveBadge(tokenId: string | null): string | null {
  if (tokenId === null || !/^[0-9]+$/.test(tokenId)) {
    return null;
  }
  try {
    return encodeBadgeShortForm(
      BORROWER_RUN.concordium.cis8004Contract.index,
      BORROWER_RUN.concordium.cis8004Contract.subindex,
      BigInt(tokenId),
    );
  } catch {
    return null;
  }
}

/**
 * Validate caller input, then fire the two key-derived hosted calls so
 * they run in parallel with local verification. A fresh completed
 * cache entry short-circuits with zero hosted requests. Malformed
 * input fires zero requests. Never throws.
 */
export function startHostedReads(
  input: BorrowerRunInput,
  options: CrossCheckOptions = {},
): StartedHostedReads {
  const cache = options.cache ?? sharedCache();
  let wallet: string;
  let normalizedKey: string;
  try {
    wallet = normalizeWallet(input.wallet);
    normalizedKey = normalizeBorrowerKey(input.publicKey);
  } catch {
    return { kind: 'invalid' };
  }
  const cacheKey = CrossCheckCache.cacheKey(wallet, normalizedKey);
  const cached = cache.getFreshCalls(cacheKey);
  if (cached !== null) {
    return { kind: 'cached', cacheKey, calls: cached };
  }
  const key = keyShape(normalizedKey);
  const cis8 = BORROWER_RUN.concordium.cis8Contract;
  const mcpOpts = { fetchFn: options.fetchFn };
  const triple = cache.getOrStartTriple(cacheKey, () => ({
    ownerOfKey: readOwnerOfKey(key, mcpOpts),
    agentByExtRef: readAgentByExtRef(Number(cis8.index), Number(cis8.subindex), key, mcpOpts),
  }));
  return { kind: 'started', cacheKey, ownerOfKey: triple.ownerOfKey, agentByExtRef: triple.agentByExtRef };
}

interface FinishOptions extends CrossCheckOptions {
  readonly graceMs?: number;
  /**
   * Skip the grace race and await every hosted call (each self-bounded
   * by its own 3 s budget). Used by the sequential buildCrossCheck
   * path only; the non-blocking path always races.
   */
  readonly waitForAll?: boolean;
}

function skippedCalls(reason: string): CrossCheckCalls {
  return {
    checkBadge: { status: 'skipped', reason },
    ownerOfKey: { status: 'skipped', reason },
    agentByExtRef: { status: 'skipped', reason },
  };
}

export type SettledTriple = {
  checkBadge: HostedCallResult<CheckedBadge>;
  ownerOfKey: HostedCallResult<KeyOwner>;
  agentByExtRef: HostedCallResult<ExtRefAgent>;
};

function assembleComparisons(
  local: BorrowerVerdict,
  calls: SettledTriple,
): { comparisons: FieldComparison[]; allMatch: boolean; anyFailed: boolean } {
  const hostedToken = calls.agentByExtRef.status === 'ok' ? calls.agentByExtRef.data.tokenId : null;
  const hostedOwner = calls.ownerOfKey.status === 'ok' ? calls.ownerOfKey.data.ownerAccount : null;
  const hostedStatus = calls.agentByExtRef.status === 'ok' ? calls.agentByExtRef.data.status : null;
  const hostedHash = calls.checkBadge.status === 'ok' ? calls.checkBadge.data.metadataHashHex : null;
  const comparisons: FieldComparison[] = [
    compare('tokenId', normalizeId(local.tokenId), hostedToken === null ? null : normalizeId(hostedToken)),
    compare('ownerAccount', local.operatorAccount, hostedOwner),
    compare('statusActive', localAgentStatus(local), hostedStatus),
    compare('metadataHash', local.cardHash === null ? null : local.cardHash.toLowerCase(), hostedHash),
  ];
  const allMatch = comparisons.every((comparison) => comparison.match);
  const anyFailed =
    calls.checkBadge.status === 'failed' ||
    calls.ownerOfKey.status === 'failed' ||
    calls.agentByExtRef.status === 'failed';
  return { comparisons, allMatch, anyFailed };
}

function assembleSettled(
  local: BorrowerVerdict,
  calls: SettledTriple,
  readAt: string,
  fromCache: boolean,
): ConcordiumCrossCheck {
  const { comparisons, allMatch, anyFailed } = assembleComparisons(local, calls);
  const anySkipped =
    calls.checkBadge.status === 'skipped' ||
    calls.ownerOfKey.status === 'skipped' ||
    calls.agentByExtRef.status === 'skipped';
  return {
    readAt,
    notBlockPinned: true as const,
    lagWarning: LAG_WARNING,
    status: anyFailed ? 'unavailable' : anySkipped ? 'partial' : 'compared',
    agreement: !anyFailed && allMatch,
    pendingNotice: null,
    pendingCalls: [],
    fromCache,
    calls,
    comparisons,
  };
}

/**
 * Finish a started cross-check: fire check_badge (badge from the local
 * tokenId), then race assembly against the grace period. Slow hosted
 * reads yield `status: "pending"` with completed evidence preserved;
 * late results land in the cache for retrieval. Never throws for
 * hosted problems; never touches the local verdict.
 */
export async function finishCrossCheck(
  started: StartedHostedReads,
  local: BorrowerVerdict,
  options: FinishOptions = {},
): Promise<ConcordiumCrossCheck> {
  const readAt = new Date().toISOString();
  const base = { readAt, notBlockPinned: true as const, lagWarning: LAG_WARNING };
  const cache = options.cache ?? sharedCache();
  try {
    if (started.kind === 'invalid') {
      return {
        ...base,
        status: 'partial',
        agreement: false,
        pendingNotice: null,
        pendingCalls: [],
        fromCache: false,
        calls: skippedCalls('caller input is invalid; the local verdict already fails it'),
        comparisons: [],
      };
    }
    if (started.kind === 'cached') {
      return assembleSettled(local, started.calls, readAt, true);
    }

    const badge = deriveBadge(local.tokenId);
    const badgePromise: Promise<HostedCallResult<CheckedBadge>> =
      badge === null
        ? Promise.resolve({ status: 'skipped', reason: 'no local token id' })
        : cache.getOrStartBadge(badge, () => readCheckBadge(badge, { fetchFn: options.fetchFn }));

    // Track per-call settlement so a pending result preserves whatever
    // completed evidence exists instead of discarding it.
    const settled: {
      checkBadge?: HostedCallResult<CheckedBadge>;
      ownerOfKey?: HostedCallResult<KeyOwner>;
      agentByExtRef?: HostedCallResult<ExtRefAgent>;
    } = {};
    void badgePromise.then((result) => {
      settled.checkBadge = result;
    });
    void started.ownerOfKey.then((result) => {
      settled.ownerOfKey = result;
    });
    void started.agentByExtRef.then((result) => {
      settled.agentByExtRef = result;
    });

    const graceMs = options.graceMs ?? CROSS_CHECK_GRACE_MS;
    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    const graceElapsed = new Promise<'expired'>((resolve) => {
      graceTimer = setTimeout(() => resolve('expired'), graceMs);
    });
    const allSettled = (async (): Promise<SettledTriple> => {
      const [ownerOfKey, agentByExtRef, checkBadge] = await Promise.all([
        started.ownerOfKey,
        started.agentByExtRef,
        badgePromise,
      ]);
      return { checkBadge, ownerOfKey, agentByExtRef };
    })();
    if (options.waitForAll === true) {
      if (graceTimer !== null) {
        clearTimeout(graceTimer);
      }
      const calls = await allSettled;
      cache.storeCompleted(started.cacheKey, calls);
      return assembleSettled(local, calls, readAt, false);
    }
    const outcome = await Promise.race([
      allSettled.then((calls): { settled: true; calls: SettledTriple } => ({ settled: true, calls })),
      graceElapsed.then((): { settled: false } => ({ settled: false })),
    ]);
    if (graceTimer !== null) {
      clearTimeout(graceTimer);
    }

    if (!outcome.settled) {
      // Pending, explicitly not a failure. Late results still land in
      // the cache via the attached continuation below.
      void allSettled.then(
        (calls) => cache.storeCompleted(started.cacheKey, calls),
        () => {},
      );
      const pendingCalls: string[] = [];
      if (settled.checkBadge === undefined) {
        pendingCalls.push('check_badge');
      }
      if (settled.ownerOfKey === undefined) {
        pendingCalls.push('owner_of_key');
      }
      if (settled.agentByExtRef === undefined) {
        pendingCalls.push('agent_by_external_reference');
      }
      return {
        ...base,
        status: 'pending',
        agreement: false,
        pendingNotice: PENDING_NOTICE,
        pendingCalls,
        fromCache: false,
        calls: {
          checkBadge: settled.checkBadge ?? { status: 'pending' },
          ownerOfKey: settled.ownerOfKey ?? { status: 'pending' },
          agentByExtRef: settled.agentByExtRef ?? { status: 'pending' },
        },
        comparisons: [],
      };
    }

    cache.storeCompleted(started.cacheKey, outcome.calls);
    return assembleSettled(local, outcome.calls, readAt, false);
  } catch {
    // Defense in depth: the cross-check must never break the local verdict.
    return {
      ...base,
      status: 'unavailable',
      agreement: false,
      pendingNotice: null,
      pendingCalls: [],
      fromCache: false,
      calls: skippedCalls('cross-check failed internally; local verdict stands'),
      comparisons: [],
    };
  }
}

/**
 * Sequential cross-check (validation, hosted reads, assembly). Kept for
 * offline tests and simple callers; production uses start/finish for
 * parallelism. Never throws for hosted problems.
 */
export async function buildCrossCheck(
  input: { readonly publicKeyInput: string; readonly walletInput: string; readonly local: BorrowerVerdict },
  options: CrossCheckOptions = {},
): Promise<ConcordiumCrossCheck> {
  const started = startHostedReads({ wallet: input.walletInput, publicKey: input.publicKeyInput }, options);
  return finishCrossCheck(started, input.local, { ...options, waitForAll: true });
}

const REGISTRATION_BUILDERS = [
  'build_cis8_canonical_bytes',
  'build_cis8_register',
  'build_register',
  'build_agent_badge',
] as const;

/**
 * Registration guidance for unregistered borrowers. Names the Concordium
 * MCP builder tools that produce UNSIGNED payloads; signing and
 * submission always stay with the key holder. Empty for registered
 * borrowers.
 */
export function buildNextSteps(local: BorrowerVerdict): string[] {
  if (local.tokenId !== null) {
    return [];
  }
  return [
    'No Concordium agent is bound to this key. Registration is a separate, key-holder-driven flow.',
    `Obtain the canonical bytes to sign with ${REGISTRATION_BUILDERS[0]} on Concordium MCP (unsigned output).`,
    `Record the key binding with a payload from ${REGISTRATION_BUILDERS[1]}, authorized by the Concordium account holder (Valen never holds keys).`,
    `Mint the agent with ${REGISTRATION_BUILDERS[2]}, then add the official badge block with ${REGISTRATION_BUILDERS[3]}.`,
  ];
}
