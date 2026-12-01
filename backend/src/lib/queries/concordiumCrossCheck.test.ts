/**
 * Tests for the hosted cross-check assembly. Hosted MCP responses are
 * stubbed; local verdicts are fixtures. Proves agreement semantics,
 * discrepancy handling, unavailability behavior, and nextSteps.
 */
import { describe, it, expect, vi } from 'vitest';
import type { BorrowerVerdict } from 'valen-verifier';
import {
  buildCrossCheck,
  buildNextSteps,
  createCrossCheckCache,
  finishCrossCheck,
  startHostedReads,
} from './concordiumCrossCheck.js';

const WALLET = '0x786d491Fb520F3D9D9c7e62156C879fe52d6921E';

const OWNER = '4Umdpy5fZUi3JQr21GUS4tap1AThci6z9n6gbsRYrtxzE8q1Ls';
const OTHER_OWNER = '4JnNAPh8mrS2BF2wcaB9Cdp83JscgvXuboxoUnnxesv39kcrCR';
const HASH = '661d498765780d3959f40e6e1f15cbf0df3b6086ef4f4ff3f907c0a89a373126';
const KEY = '040cc033e6dbe939d0ae9d70c14c288d74a07055ed80f19d2d1cf2c5993c5fec04abba511215a06001bd9e9686fc2c8d09b15e4540f2cce34b2ed3a8e0e633e065';

function localVerdict(overrides: Partial<BorrowerVerdict> & { statusRow?: string | null }): BorrowerVerdict {
  const { statusRow, ...rest } = overrides;
  return {
    verifiedBorrower: true,
    identity: {
      verdict: 'PASS',
      checks: statusRow === null || statusRow === undefined ? [] : [{ name: 'B5-agent', rows: [{ raw: statusRow }] }],
    },
    valenAgent: { verdict: 'PASS', agentId: '1', checks: [] },
    recipientApproval: { approved: true, label: null, categoryHex: null, checks: [] },
    operatorAccount: OWNER,
    tokenId: '1574',
    cardHash: HASH,
    concordiumBlock: '51524258',
    arcBlock: '75015758',
    limits: [],
    ...rest,
  } as unknown as BorrowerVerdict;
}

function envelope(inner: unknown): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 'x',
    result: { content: [{ type: 'text', text: JSON.stringify(inner) }], isError: false },
  });
}

/** Route stubbed responses by requested tool name. */
function routingFetch(routes: Record<string, unknown>) {
  const calls: string[] = [];
  const fetchFn = vi.fn(async (_url: unknown, init: { body: string }) => {
    const request = JSON.parse(String(init.body)) as { params: { name: string } };
    calls.push(request.params.name);
    const route = routes[request.params.name];
    if (route instanceof Error) {
      throw route;
    }
    return { status: 200, headers: new Headers({}), text: async () => envelope(route ?? null) };
  });
  return { fetchFn: fetchFn as unknown as typeof fetch, calls };
}

const BADGE_OK = {
  token_id: 1574,
  on_chain: { owner_account: OWNER, status: 'Active', metadata_hash_hex: HASH },
  badge_valid: true,
};
const OWNER_OK = { owner: OWNER, status: 'Active', proof_scheme: 'ethereum-personal-sign' };
const EXTREF_OK = {
  token_id: '1574',
  owner_account: OWNER,
  status: 'Active',
  metadata_hash_hex: HASH,
  agent_uri: 'https://example.com/card.json',
};

describe('concordiumCrossCheck', () => {
  it('X1: full agreement lists all four compared fields', async () => {
    const local = localVerdict({ statusRow: 'status=Active owner=ca247a0d...' });
    const { fetchFn } = routingFetch({ check_badge: BADGE_OK, owner_of_key: OWNER_OK, agent_by_external_reference: EXTREF_OK });
    const result = await buildCrossCheck({ publicKeyInput: KEY, walletInput: WALLET, local }, { fetchFn, cache: createCrossCheckCache() });
    expect(result.status).toBe('compared');
    expect(result.agreement).toBe(true);
    expect(result.notBlockPinned).toBe(true);
    expect(result.lagWarning).toContain('lag');
    expect(result.comparisons).toEqual([
      { field: 'tokenId', local: '1574', hosted: '1574', match: true },
      { field: 'ownerAccount', local: OWNER, hosted: OWNER, match: true },
      { field: 'statusActive', local: 'Active', hosted: 'Active', match: true },
      { field: 'metadataHash', local: HASH, hosted: HASH, match: true },
    ]);
  });

  it('X2: unregistered borrower agrees on absence (partial, badge skipped)', async () => {
    const local = localVerdict({
      verifiedBorrower: false,
      operatorAccount: null,
      tokenId: null,
      cardHash: null,
      statusRow: null,
    });
    const { fetchFn, calls } = routingFetch({ owner_of_key: null, agent_by_external_reference: null });
    const result = await buildCrossCheck({ publicKeyInput: KEY, walletInput: WALLET, local }, { fetchFn, cache: createCrossCheckCache() });
    expect(result.status).toBe('partial');
    expect(result.agreement).toBe(true);
    expect(result.calls.checkBadge.status).toBe('skipped');
    expect(calls.sort()).toEqual(['agent_by_external_reference', 'owner_of_key']);
    expect(result.comparisons.every((comparison) => comparison.match)).toBe(true);
  });

  it('X3: hosted disagreement is flagged without touching the local verdict', async () => {
    const local = localVerdict({ statusRow: 'status=Active owner=ca247a0d...' });
    const { fetchFn } = routingFetch({
      check_badge: BADGE_OK,
      owner_of_key: { ...OWNER_OK, owner: OTHER_OWNER },
      agent_by_external_reference: EXTREF_OK,
    });
    const result = await buildCrossCheck({ publicKeyInput: KEY, walletInput: WALLET, local }, { fetchFn, cache: createCrossCheckCache() });
    expect(result.status).toBe('compared');
    expect(result.agreement).toBe(false);
    const ownerComparison = result.comparisons.find((comparison) => comparison.field === 'ownerAccount');
    expect(ownerComparison).toEqual({ field: 'ownerAccount', local: OWNER, hosted: OTHER_OWNER, match: false });
    expect(local.verifiedBorrower).toBe(true);
  });

  it('X4: hosted outage yields unavailable, never throws', async () => {
    const local = localVerdict({ statusRow: 'status=Active owner=ca247a0d...' });
    const { fetchFn } = routingFetch({
      check_badge: new Error('fetch failed'),
      owner_of_key: new Error('fetch failed'),
      agent_by_external_reference: new Error('fetch failed'),
    });
    const result = await buildCrossCheck({ publicKeyInput: KEY, walletInput: WALLET, local }, { fetchFn, cache: createCrossCheckCache() });
    expect(result.status).toBe('unavailable');
    expect(result.agreement).toBe(false);
    expect(result.calls.ownerOfKey.status).toBe('failed');
    expect(local.verifiedBorrower).toBe(true);
  });

  it('X5: check_badge is skipped without a local token id while others run', async () => {
    const local = localVerdict({ tokenId: null, cardHash: null, statusRow: 'status=Active owner=ca247a0d...' });
    const { fetchFn, calls } = routingFetch({ owner_of_key: OWNER_OK, agent_by_external_reference: EXTREF_OK });
    const result = await buildCrossCheck({ publicKeyInput: KEY, walletInput: WALLET, local }, { fetchFn, cache: createCrossCheckCache() });
    expect(result.calls.checkBadge).toMatchObject({ status: 'skipped' });
    expect(calls).toHaveLength(2);
    // tokenId: local null vs hosted 1574 -> mismatch, so no false agreement.
    expect(result.agreement).toBe(false);
  });

  it('X6: nextSteps names the registration builders only when unregistered', () => {
    const unregistered = localVerdict({ verifiedBorrower: false, tokenId: null, statusRow: null });
    const steps = buildNextSteps(unregistered);
    for (const tool of ['build_cis8_canonical_bytes', 'build_cis8_register', 'build_register', 'build_agent_badge']) {
      expect(steps.join('\n')).toContain(tool);
    }
    expect(steps.join('\n')).not.toMatch(/broadcast/i);
    expect(steps.join('\n')).toContain('never holds keys');

    const registered = localVerdict({ statusRow: 'status=Active owner=ca247a0d...' });
    expect(buildNextSteps(registered)).toEqual([]);
  });

  it('X7: malformed caller key skips all calls without throwing', async () => {
    const local = localVerdict({ verifiedBorrower: false, statusRow: null });
    const { fetchFn, calls } = routingFetch({});
    const result = await buildCrossCheck({ publicKeyInput: '0xZZZ', walletInput: WALLET, local }, { fetchFn, cache: createCrossCheckCache() });
    expect(result.status).toBe('partial');
    expect(result.agreement).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe('non-blocking cross-check', () => {
  const INPUT = { wallet: WALLET, publicKey: KEY };

  /** Fetch stub with manually resolved responses, recording calls by tool. */
  function deferredFetch() {
    const calls: string[] = [];
    const resolvers: Array<(body: string) => void> = [];
    const fetchFn = vi.fn(
      (_url: unknown, init: { body: string }) =>
        new Promise((resolve) => {
          const request = JSON.parse(String(init.body)) as { params: { name: string } };
          calls.push(request.params.name);
          resolvers.push((body: string) =>
            resolve({ status: 200, headers: new Headers({}), text: async () => body }),
          );
        }),
    );
    return { fetchFn: fetchFn as unknown as typeof fetch, calls, resolvers };
  }

  function flush(times = 10): Promise<void> {
    let chain: Promise<void> = Promise.resolve();
    for (let i = 0; i < times; i += 1) {
      chain = chain.then(() => Promise.resolve());
    }
    return chain;
  }

  it('N1: malformed input fires zero hosted requests', async () => {
    const cache = createCrossCheckCache();
    const badKey = startHostedReads({ wallet: WALLET, publicKey: '0xZZZ' }, { cache });
    expect(badKey.kind).toBe('invalid');
    const badWallet = startHostedReads({ wallet: 'not-an-address', publicKey: KEY }, { cache });
    expect(badWallet.kind).toBe('invalid');
    expect(cache.completedSize()).toBe(0);
  });

  it('N2: hosted reads fire at start, before local verification runs', async () => {
    const { fetchFn, calls, resolvers } = deferredFetch();
    const cache = createCrossCheckCache();
    const started = startHostedReads(INPUT, { fetchFn, cache });
    expect(started.kind).toBe('started');
    expect(calls.sort()).toEqual(['agent_by_external_reference', 'owner_of_key']);
    resolvers[0]?.(envelope({ owner: OWNER, status: 'Active', proof_scheme: 's' }));
    resolvers[1]?.(envelope({ token_id: '1574', owner_account: OWNER, status: 'Active', metadata_hash_hex: HASH }));
    const local = localVerdict({ statusRow: 'status=Active owner=ca247a0d...' });
    const finishPromise = finishCrossCheck(started, local, { fetchFn, cache, graceMs: 1000 });
    await flush();
    resolvers[2]?.(envelope(BADGE_OK));
    const result = await finishPromise;
    expect(calls).toHaveLength(3);
    expect(result.status).not.toBe('pending');
  });

  it('N3: grace expiry returns pending, explicitly not a failure', async () => {
    const hanging = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;
    const cache = createCrossCheckCache();
    const started = startHostedReads(INPUT, { fetchFn: hanging, cache });
    const local = localVerdict({ statusRow: 'status=Active owner=ca247a0d...' });
    const before = JSON.stringify(local);
    const result = await finishCrossCheck(started, local, { fetchFn: hanging, cache, graceMs: 50 });
    expect(result.status).toBe('pending');
    expect(result.agreement).toBe(false);
    expect(result.pendingNotice).toContain('not a failure');
    expect(result.pendingNotice).toContain('still running');
    expect([...result.pendingCalls].sort()).toEqual(['agent_by_external_reference', 'check_badge', 'owner_of_key']);
    expect(result.comparisons).toEqual([]);
    expect(JSON.stringify(local)).toBe(before);
  });

  it('N4: late results land in cache and serve retrieval with zero new requests', async () => {
    const { fetchFn, calls, resolvers } = deferredFetch();
    const cache = createCrossCheckCache();
    const local = localVerdict({ statusRow: 'status=Active owner=ca247a0d...' });
    const started = startHostedReads(INPUT, { fetchFn, cache });
    // Nothing resolves: grace expires first.
    const pending = await finishCrossCheck(started, local, { fetchFn, cache, graceMs: 30 });
    expect(pending.status).toBe('pending');
    expect(calls).toHaveLength(3);
    // Hosted calls finish late; the background continuation caches them.
    resolvers[0]?.(envelope(OWNER_OK));
    resolvers[1]?.(envelope(EXTREF_OK));
    resolvers[2]?.(envelope(BADGE_OK));
    await flush(20);
    const callsBefore = calls.length;
    const started2 = startHostedReads(INPUT, { fetchFn, cache });
    expect(started2.kind).toBe('cached');
    const retrieved = await finishCrossCheck(started2, local, { fetchFn, cache, graceMs: 20 });
    expect(calls.length).toBe(callsBefore);
    expect(retrieved.fromCache).toBe(true);
    expect(retrieved.status).toBe('compared');
    expect(retrieved.agreement).toBe(true);
  });

  it('N5: expired entries are never served', async () => {
    let now = 1000000;
    const cache = createCrossCheckCache({ ttlMs: 1000, now: () => now });
    const { fetchFn } = routingFetch({ check_badge: BADGE_OK, owner_of_key: OWNER_OK, agent_by_external_reference: EXTREF_OK });
    const local = localVerdict({ statusRow: 'status=Active owner=ca247a0d...' });
    const first = await finishCrossCheck(startHostedReads(INPUT, { fetchFn, cache }), local, { fetchFn, cache });
    expect(first.status).toBe('compared');
    expect(first.fromCache).toBe(false);
    now += 1001;
    const second = startHostedReads(INPUT, { fetchFn, cache });
    expect(second.kind).toBe('started');
  });

  it('N6: cache size is bounded with oldest-first eviction', async () => {
    const cache = createCrossCheckCache({ maxEntries: 2 });
    const walletFor = (byte: string) => `0x${byte.repeat(20)}`;
    for (const byte of ['11', '22', '33']) {
      const { fetchFn } = routingFetch({ check_badge: null, owner_of_key: null, agent_by_external_reference: null });
      const input = { wallet: walletFor(byte), publicKey: KEY };
      const started = startHostedReads(input, { fetchFn, cache });
      const local = localVerdict({ verifiedBorrower: false, tokenId: null, operatorAccount: null, cardHash: null, statusRow: null });
      await finishCrossCheck(started, local, { fetchFn, cache, graceMs: 500 });
    }
    expect(cache.completedSize()).toBe(2);
    const { fetchFn, calls } = routingFetch({ check_badge: null, owner_of_key: null, agent_by_external_reference: null });
    const repeat = startHostedReads({ wallet: walletFor('11'), publicKey: KEY }, { fetchFn, cache });
    expect(repeat.kind).toBe('started');
    expect(calls.length).toBeGreaterThan(0);
  });

  it('N7: concurrent identical borrowers share one in-flight triple', async () => {
    const { fetchFn, calls } = deferredFetch();
    const cache = createCrossCheckCache();
    const first = startHostedReads(INPUT, { fetchFn, cache });
    const second = startHostedReads(INPUT, { fetchFn, cache });
    expect(first.kind).toBe('started');
    expect(second.kind).toBe('started');
    expect(calls).toHaveLength(2);
  });

  it('N8: hosted failure is unavailable with the verdict untouched', async () => {
    const failing = (() => Promise.reject(new Error('fetch failed'))) as unknown as typeof fetch;
    const cache = createCrossCheckCache();
    const started = startHostedReads(INPUT, { fetchFn: failing, cache });
    const local = localVerdict({ statusRow: 'status=Active owner=ca247a0d...' });
    const before = JSON.stringify(local);
    const result = await finishCrossCheck(started, local, { fetchFn: failing, cache, graceMs: 500 });
    expect(result.status).toBe('unavailable');
    expect(result.agreement).toBe(false);
    expect(JSON.stringify(local)).toBe(before);
    expect(local.verifiedBorrower).toBe(true);
  });

  it('N9: hosted disagreement keeps agreement false with the verdict untouched', async () => {
    const cache = createCrossCheckCache();
    const { fetchFn } = routingFetch({
      check_badge: BADGE_OK,
      owner_of_key: { owner: '4JnNAPh8mrS2BF2wcaB9Cdp83JscgvXuboxoUnnxesv39kcrCR', status: 'Active' },
      agent_by_external_reference: EXTREF_OK,
    });
    const started = startHostedReads(INPUT, { fetchFn, cache });
    const local = localVerdict({ statusRow: 'status=Active owner=ca247a0d...' });
    const result = await finishCrossCheck(started, local, { fetchFn, cache, graceMs: 500 });
    expect(result.status).toBe('compared');
    expect(result.agreement).toBe(false);
    expect(local.verifiedBorrower).toBe(true);
  });
});
