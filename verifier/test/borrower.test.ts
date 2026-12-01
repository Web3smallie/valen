/**
 * Borrower verification tests (P2a). Fully offline: stub Concordium/Arc
 * transports and stub card fetches; no chain reads, no writes. Happy path
 * replays fixtures captured from live reads of the test borrower
 * (wallet 0x786d…921E, token 1574); the Valen-deployer case replays the
 * phase-1 service fixtures.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { ArcReads } from '../src/arc/contracts.js';
import { encodeExternalReferenceParam } from '../src/concordium/agentView.js';
import type { ConcordiumTransports } from '../src/concordium/node.js';
import { MAX_CARD_BYTES, type FetchFunction } from '../src/card/fetch.js';
import {
  BorrowerInputError,
  capUntrustedText,
  decodeRecipients,
  normalizeBorrowerKey,
  normalizeWallet,
} from '../src/borrower/encoding.js';
import { verifyBorrower, type BorrowerDependencies } from '../src/borrower/verifyBorrower.js';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const AGENTOF_1574 = readFileSync(join(fixtures, 'borrower-agentof-1574.hex'), 'utf8').trim();
const OWNEROFKEY = readFileSync(join(fixtures, 'borrower-ownerofkey.hex'), 'utf8').trim();
const CARD_BYTES = readFileSync(join(fixtures, 'borrower-card.json'));
const ARC_FIXTURE = JSON.parse(readFileSync(join(fixtures, 'borrower-arc.json'), 'utf8')) as {
  chainId: number;
  finalizedBlock: number;
  walletToAgent: string;
  isAuthorizedWallet: string;
  isApproved: string;
  recipients: string;
};
// Phase-1 service fixtures, reused for the Valen-deployer negative.
const SERVICE_AGENTOF = readFileSync(join(fixtures, 'agentof-1507.hex'), 'utf8').trim();
const SERVICE_OWNEROFKEY = readFileSync(join(fixtures, 'ownerofkey-valen.hex'), 'utf8').trim();
const SERVICE_CARD = readFileSync(join(fixtures, 'agent-card.json'));

const WALLET = '0x786d491Fb520F3D9D9c7e62156C879fe52d6921E';
const WALLET_LOWER = WALLET.toLowerCase();
const KEY_XY =
  '0cc033e6dbe939d0ae9d70c14c288d74a07055ed80f19d2d1cf2c5993c5fec04abba511215a06001bd9e9686fc2c8d09b15e4540f2cce34b2ed3a8e0e633e065';
const KEY_04 = `04${KEY_XY}`;
const OFF_CURVE_KEY = `04${KEY_XY.slice(0, -1)}4`;
const VALEN_KEY = '04e6a2ba9a7bafb29119156252e2e42e4e7695d478cb26a118ee83c0471beb9b2dc9b52073d094fdceb7aaf718b0c750905965cebed0df1e4aaa157ec3f9852cab';
const VALEN_WALLET = '0xB0E8Ba6aFe21371AD4001e611224FC200FD10144';
const ZERO_WORD = '0x0000000000000000000000000000000000000000000000000000000000000000';

interface StubWorld {
  chainId: number;
  chainIdError: string | null;
  finalizedError: string | null;
  ownerOfKey: string | 'ERROR';
  agentOf: string[];
  extref: string | 'ERROR';
  cardBytes: Buffer | 'ERROR' | '404';
  walletToAgent: string;
  isAuthorized: string;
  isApproved: string;
  recipients: string;
}

function happyWorld(): StubWorld {
  return {
    chainId: ARC_FIXTURE.chainId,
    chainIdError: null,
    finalizedError: null,
    ownerOfKey: OWNEROFKEY,
    agentOf: [AGENTOF_1574, AGENTOF_1574],
    extref: AGENTOF_1574,
    cardBytes: CARD_BYTES,
    walletToAgent: ARC_FIXTURE.walletToAgent,
    isAuthorized: ARC_FIXTURE.isAuthorizedWallet,
    isApproved: ARC_FIXTURE.isApproved,
    recipients: ARC_FIXTURE.recipients,
  };
}

interface NodeCall {
  readonly method: string;
  readonly contract?: { index: bigint; subindex: bigint };
  readonly tokenId?: bigint;
  readonly key?: { namespace: string; keyType: string; publicKeyHex: string };
  readonly extrefHex?: string;
  readonly blockHash?: string;
}

function stubNode(world: StubWorld, calls: NodeCall[]): ConcordiumTransports {
  return {
    endpoint: 'stub',
    getFinalizedBlock: async () => {
      calls.push({ method: 'getFinalizedBlock' });
      if (world.finalizedError !== null) {
        throw new Error(world.finalizedError);
      }
      return { hash: 'ff'.repeat(32), height: '51505656' };
    },
    invokeAgentOf: async (contract, tokenId, blockHash) => {
      calls.push({ method: 'invokeAgentOf', contract, tokenId, blockHash });
      const next = world.agentOf.shift();
      if (next === undefined) {
        throw new Error('stub: agentOf called too often');
      }
      return next;
    },
    invokeOwnerOfKey: async (contract, key, blockHash) => {
      calls.push({ method: 'invokeOwnerOfKey', contract, key: { ...key }, blockHash });
      if (world.ownerOfKey === 'ERROR') {
        throw new Error('stub ownerOfKey failure');
      }
      return world.ownerOfKey;
    },
    invokeAgentByExternalReference: async (contract, extrefHex, blockHash) => {
      calls.push({ method: 'invokeAgentByExternalReference', contract, extrefHex, blockHash });
      if (world.extref === 'ERROR') {
        throw new Error('stub extref failure');
      }
      return world.extref;
    },
  };
}

interface ArcCall {
  readonly to: string;
  readonly data: string;
  readonly blockTag: string;
}

function stubArc(world: StubWorld, reads: string[], calls: ArcCall[] = []): ArcReads {
  const finalized = BigInt(ARC_FIXTURE.finalizedBlock);
  return {
    endpoint: 'stub',
    getChainId: async () => {
      reads.push('getChainId');
      if (world.chainIdError !== null) {
        throw new Error(world.chainIdError);
      }
      return world.chainId;
    },
    getFinalizedBlockNumber: async () => {
      reads.push('getFinalizedBlockNumber');
      if (world.finalizedError !== null) {
        throw new Error(world.finalizedError);
      }
      return finalized;
    },
    getCode: async () => {
      throw new Error('stub: unexpected getCode');
    },
    call: async (to: string, data: string, blockTag: 'finalized') => {
      reads.push(`call:${data.slice(0, 10)}`);
      calls.push({ to, data, blockTag });
      const selector = data.slice(0, 10).toLowerCase();
      if (selector === '0xe16abb17') {
        return world.walletToAgent;
      }
      if (selector === '0xefac70fe') {
        // Faithful registry mock: only agent 1 exists, so any other id is unauthorized.
        const idArg = data.slice(10, 74);
        return idArg === `${'0'.repeat(63)}1` ? world.isAuthorized : ZERO_WORD;
      }
      if (selector === '0x673448dd') {
        return world.isApproved;
      }
      if (selector === '0xeb820312') {
        return world.recipients;
      }
      throw new Error(`stub: unexpected selector ${selector} to ${to}`);
    },
    getStorageAt: async () => {
      throw new Error('stub: unexpected getStorageAt');
    },
    getLogsByBlockRange: async () => {
      throw new Error('stub: unexpected getLogs');
    },
  };
}

function stubFetch(world: StubWorld, calls: string[]): FetchFunction {
  return (async (url: string) => {
    calls.push(url);
    if (world.cardBytes === 'ERROR') {
      throw new Error('stub fetch failure');
    }
    if (world.cardBytes === '404') {
      return new Response('missing', { status: 404 });
    }
    return new Response(new Uint8Array(world.cardBytes), { status: 200 });
  }) as FetchFunction;
}

function deps(
  world: StubWorld,
  reads: string[],
  fetches: string[],
  nodeCalls: NodeCall[] = [],
  arcCalls: ArcCall[] = [],
): BorrowerDependencies {
  return {
    concordium: stubNode(world, nodeCalls),
    arc: stubArc(world, reads, arcCalls),
    fetchFn: stubFetch(world, fetches),
  };
}

function strEnc(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bytes.length);
  return Buffer.concat([length, bytes]).toString('hex');
}

function u64leHex(value: bigint): string {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(value);
  return buffer.toString('hex');
}

/** Build a synthetic agentOf record (found tag + full view + no trailing bytes). */
function buildAgentOfHex(parts: {
  tokenId?: bigint;
  ownerHex?: string;
  uri?: string | null;
  hashHex?: string | null;
  extrefKey?: string | null;
  extrefContract?: { index: bigint; subindex: bigint };
  status?: 'Active' | 'Revoked';
}): string {
  const tokenId = parts.tokenId ?? 1574n;
  const ownerHex = (parts.ownerHex ?? 'ca247a0dfe8a57fd07830a85bfba77371e9c5bd1f49c8f2c11d097f438adfe95').toLowerCase();
  const uri = parts.uri === undefined ? 'https://example.invalid/pinned/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/card.json' : parts.uri;
  const hashHex = parts.hashHex === undefined ? 'bb'.repeat(32) : parts.hashHex;
  const key = parts.extrefKey === undefined ? KEY_04.toLowerCase() : parts.extrefKey;
  const contract = parts.extrefContract ?? { index: 12801n, subindex: 0n };
  const status = parts.status ?? 'Active';
  let hex = `0108${u64leHex(tokenId)}${ownerHex}`;
  hex += uri === null ? '00' : `01${strEnc(uri)}`;
  hex += hashHex === null ? '00' : `01${hashHex.toLowerCase()}`;
  if (key === null) {
    hex += '00';
  } else {
    hex += `01${u64leHex(contract.index)}${u64leHex(contract.subindex)}00${strEnc('eip155:5042002')}${strEnc('secp256k1-uncompressed')}`;
    const keyBytes = Buffer.from(key.toLowerCase(), 'hex');
    const length = Buffer.alloc(4);
    length.writeUInt32LE(keyBytes.length);
    hex += Buffer.concat([length, keyBytes]).toString('hex');
  }
  hex += `01${ownerHex}`;
  hex += status === 'Active' ? '00' : '01';
  hex += u64leHex(1796023871830n);
  hex += '0000';
  return hex;
}

/** Build a synthetic ownerOfKey record (found tag + binding view). */
function buildOwnerOfKeyHex(parts: {
  ownerHex?: string;
  scheme?: string;
  status?: 'Active' | 'Revoked';
}): string {
  const ownerHex = (parts.ownerHex ?? 'ca247a0dfe8a57fd07830a85bfba77371e9c5bd1f49c8f2c11d097f438adfe95').toLowerCase();
  const scheme = parts.scheme ?? 'ethereum-personal-sign';
  const status = parts.status ?? 'Active';
  let hex = `01${ownerHex}`;
  hex += strEnc('eip155:5042002');
  hex += strEnc('secp256k1-uncompressed');
  const keyBytes = Buffer.from(KEY_04.toLowerCase(), 'hex');
  const length = Buffer.alloc(4);
  length.writeUInt32LE(keyBytes.length);
  hex += Buffer.concat([length, keyBytes]).toString('hex');
  hex += strEnc(scheme);
  hex += '00000000';
  hex += status === 'Active' ? '00' : '01';
  hex += u64leHex(1796023700000n);
  return hex;
}

/** Deterministic PRNG (fixed seed) for robustness fuzzing. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('borrower input validation (offline)', () => {
  it('normalizes 04-prefixed, bare, and 0x forms to one encoding', () => {
    expect(normalizeBorrowerKey(KEY_04)).toBe(KEY_04.toLowerCase());
    expect(normalizeBorrowerKey(`0x${KEY_04}`)).toBe(KEY_04.toLowerCase());
    expect(normalizeBorrowerKey(KEY_XY)).toBe(KEY_04.toLowerCase());
    expect(normalizeBorrowerKey(`0x${KEY_XY}`)).toBe(KEY_04.toLowerCase());
  });

  it('rejects ambiguous and malformed keys', () => {
    expect(() => normalizeBorrowerKey(KEY_XY.slice(0, 126))).toThrow(BorrowerInputError);
    expect(() => normalizeBorrowerKey(`${KEY_04}00`)).toThrow(BorrowerInputError);
    expect(() => normalizeBorrowerKey('zz'.repeat(64))).toThrow(BorrowerInputError);
    expect(() => normalizeBorrowerKey('0x1234')).toThrow(BorrowerInputError);
  });

  it('validates wallets and EIP-55 checksums', () => {
    expect(normalizeWallet(WALLET)).toBe(WALLET_LOWER);
    expect(normalizeWallet(WALLET_LOWER)).toBe(WALLET_LOWER);
    expect(normalizeWallet(`0x${WALLET.slice(2).toUpperCase()}`)).toBe(WALLET_LOWER);
    expect(() => normalizeWallet(WALLET.replace('F3D9', 'f3D9'))).toThrow(BorrowerInputError);
    expect(() => normalizeWallet('not-an-address')).toThrow(BorrowerInputError);
  });

  it('decodes the recipients record and caps untrusted text', () => {
    const record = decodeRecipients(ARC_FIXTURE.recipients);
    expect(record.approved).toBe(true);
    expect(record.categoryHex).toBe(`0x${Buffer.from('test-agent', 'utf8').toString('hex')}${'00'.repeat(22)}`);
    expect(record.label).toBe('valen-test-agent');
    expect(capUntrustedText('x'.repeat(500))).toEqual({ value: 'x'.repeat(200), untrusted: true });
    expect(() => decodeRecipients('0x1234')).toThrow(BorrowerInputError);
  });

  it('decodes a zero record (unregistered wallet, 4-word return)', () => {
    const record = decodeRecipients(`0x${'00'.repeat(32)}${'00'.repeat(32)}${'00'.repeat(31)}60${'00'.repeat(32)}`);
    expect(record.approved).toBe(false);
    expect(record.categoryHex).toBe(`0x${'00'.repeat(32)}`);
    expect(record.label).toBe('');
  });
});

describe('verifyBorrower happy path (captured live reads)', () => {
  it('verifies the test borrower end to end', async () => {
    const world = happyWorld();
    const reads: string[] = [];
    const fetches: string[] = [];
    const verdict = await verifyBorrower(deps(world, reads, fetches), { wallet: WALLET, publicKey: `0x${KEY_XY}` });
    expect(verdict.verifiedBorrower).toBe(true);
    expect(verdict.identity.verdict).toBe('PASS');
    expect(verdict.valenAgent.verdict).toBe('PASS');
    expect(verdict.valenAgent.agentId).toBe('1');
    expect(verdict.operatorAccount).toBe('4Umdpy5fZUi3JQr21GUS4tap1AThci6z9n6gbsRYrtxzE8q1Ls');
    expect(verdict.tokenId).toBe('1574');
    const cardHash = createHash('sha256').update(CARD_BYTES).digest('hex');
    expect(verdict.cardHash).toBe(cardHash);
    expect(verdict.concordiumBlock).toBe('finalized #51505656');
    expect(verdict.arcBlock).toBe(`finalized #${ARC_FIXTURE.finalizedBlock}`);
    expect(verdict.recipientApproval.approved).toBe(true);
    expect(verdict.recipientApproval.label).toEqual({ value: 'valen-test-agent', untrusted: true });
    expect(verdict.limits.length).toBe(4);
    for (const check of [...verdict.identity.checks, ...verdict.valenAgent.checks]) {
      expect(check.verdict, `check ${check.name}`).toBe('PASS');
    }
  });

  it('accepts the bare key form identically', async () => {
    const world = happyWorld();
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET_LOWER, publicKey: KEY_XY });
    expect(verdict.verifiedBorrower).toBe(true);
  });
});

describe('verifyBorrower negatives (offline)', () => {
  it('key does not derive to wallet', async () => {
    const world = happyWorld();
    const verdict = await verifyBorrower(deps(world, [], []), {
      wallet: '0x0000000000000000000000000000000000000001',
      publicKey: KEY_04,
    });
    expect(verdict.verifiedBorrower).toBe(false);
    expect(verdict.identity.checks[1]?.verdict).toBe('FAIL');
  });

  it('key is not on curve', async () => {
    const world = happyWorld();
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: OFF_CURVE_KEY });
    expect(verdict.verifiedBorrower).toBe(false);
    expect(verdict.identity.checks[1]?.verdict).toBe('FAIL');
  });

  it('no CIS-8 binding', async () => {
    const world = happyWorld();
    world.ownerOfKey = '00';
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(false);
    expect(verdict.identity.checks[2]?.verdict).toBe('FAIL');
  });

  it('binding owner differs from agent owner', async () => {
    const world = happyWorld();
    const other = `01${'11'.repeat(32)}${OWNEROFKEY.slice(2 + 64)}`;
    world.ownerOfKey = other;
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(false);
  });

  it('revoked agent token', async () => {
    const world = happyWorld();
    const revoked = buildAgentOfHex({ status: 'Revoked' });
    world.agentOf = [revoked, revoked];
    world.extref = revoked;
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(false);
  });

  it('extref points at a different key', async () => {
    const world = happyWorld();
    const other = buildAgentOfHex({ extrefKey: VALEN_KEY.toLowerCase() });
    world.agentOf = [other, other];
    world.extref = other;
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(false);
  });

  it('card hash mismatch', async () => {
    const world = happyWorld();
    world.cardBytes = SERVICE_CARD;
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(false);
  });

  it('card badge tokenAddress mismatch', async () => {
    const world = happyWorld();
    const card = JSON.parse(CARD_BYTES.toString('utf8')) as Record<string, unknown>;
    const extensions = (card['capabilities'] as Record<string, unknown>)['extensions'] as Array<
      Record<string, unknown>
    >;
    const params = extensions[0]?.['params'] as Record<string, unknown>;
    params['tokenAddress'] = 'ccd:4221332d34e1694168c2a0c0b3fd0f27/cis-2:JyP9YAskQ5pWBESxthBcf';
    world.cardBytes = Buffer.from(JSON.stringify(card), 'utf8');
    // Re-point the pinned hash at the mutated bytes so the failure is the badge, not the hash.
    const mutatedHash = createHash('sha256').update(world.cardBytes).digest('hex');
    const record = buildAgentOfHex({ hashHex: mutatedHash });
    world.agentOf = [record, record];
    world.extref = record;
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(false);
  });

  it('mutable agent_uri fails URL policy', async () => {
    const world = happyWorld();
    const record = buildAgentOfHex({
      uri: 'https://raw.githubusercontent.com/Web3smallie/valen/master/agent-card/borrower-agent-card.json',
    });
    world.agentOf = [record, record];
    world.extref = record;
    const fetches: string[] = [];
    const verdict = await verifyBorrower(deps(world, [], fetches), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(false);
    expect(fetches).toEqual([]);
  });

  it('wallet not registered in AgentRegistry', async () => {
    const world = happyWorld();
    world.walletToAgent = ZERO_WORD;
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(false);
    expect(verdict.identity.verdict).toBe('PASS');
    expect(verdict.valenAgent.verdict).toBe('FAIL');
  });

  it('registered but unauthorized wallet fails valenAgent', async () => {
    const world = happyWorld();
    world.isAuthorized = ZERO_WORD;
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(false);
    expect(verdict.valenAgent.verdict).toBe('FAIL');
  });

  it('wrong chain id fails before any contract read', async () => {
    const world = happyWorld();
    world.chainId = 1;
    const reads: string[] = [];
    const verdict = await verifyBorrower(deps(world, reads, []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(false);
    expect(reads).toEqual(['getChainId']);
  });

  it('transport failure is INCONCLUSIVE and overall FAIL', async () => {
    const world = happyWorld();
    world.ownerOfKey = 'ERROR';
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(false);
    expect(verdict.identity.verdict).toBe('FAIL');
    expect(verdict.identity.checks[2]?.verdict).toBe('INCONCLUSIVE');
  });

  it('TOCTOU change fails the run', async () => {
    const world = happyWorld();
    world.agentOf = [AGENTOF_1574, buildAgentOfHex({})];
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(false);
  });

  it('recipient approval never decides the verdict', async () => {
    const world = happyWorld();
    world.isApproved = ZERO_WORD;
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(true);
    expect(verdict.recipientApproval.approved).toBe(false);
  });

  it('Valen deployer: identity PASS, valenAgent FAIL, overall false', async () => {
    const world = happyWorld();
    world.ownerOfKey = SERVICE_OWNEROFKEY;
    world.agentOf = [SERVICE_AGENTOF, SERVICE_AGENTOF];
    world.extref = SERVICE_AGENTOF;
    world.cardBytes = SERVICE_CARD;
    world.walletToAgent = ZERO_WORD;
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: VALEN_WALLET, publicKey: VALEN_KEY });
    expect(verdict.identity.verdict).toBe('PASS');
    expect(verdict.valenAgent.verdict).toBe('FAIL');
    expect(verdict.verifiedBorrower).toBe(false);
    expect(verdict.operatorAccount).toBe('4JnNAPh8mrS2BF2wcaB9Cdp83JscgvXuboxoUnnxesv39kcrCR');
    expect(verdict.tokenId).toBe('1507');
  });

  it('inactive CIS-8 binding fails B3', async () => {
    const world = happyWorld();
    world.ownerOfKey = buildOwnerOfKeyHex({ status: 'Revoked' });
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(false);
    expect(verdict.identity.checks[2]?.verdict).toBe('FAIL');
  });

  it('wrong binding scheme fails B3', async () => {
    const world = happyWorld();
    world.ownerOfKey = buildOwnerOfKeyHex({ scheme: 'unknown-scheme' });
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(false);
    expect(verdict.identity.checks[2]?.verdict).toBe('FAIL');
  });

  it('extref pointing at the wrong contract fails B5', async () => {
    const world = happyWorld();
    const other = buildAgentOfHex({ extrefContract: { index: 9999n, subindex: 0n } });
    world.agentOf = [other, other];
    world.extref = other;
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(false);
  });

  it('malformed extref key fails structured instead of throwing (C1 regression)', async () => {
    const world = happyWorld();
    const broken = buildAgentOfHex({ extrefKey: 'aabb' });
    world.agentOf = [broken, broken];
    world.extref = broken;
    let verdict = null;
    let threw: unknown = null;
    try {
      verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    } catch (error) {
      threw = error;
    }
    expect(threw, 'verifyBorrower must not throw').toBe(null);
    expect(verdict?.verifiedBorrower).toBe(false);
    expect(verdict?.identity.checks.some((check) => check.name === 'B5-agent-record' && check.verdict === 'FAIL')).toBe(
      true,
    );
  });

  it('missing capabilities.extensions fails B6', async () => {
    const world = happyWorld();
    const card = { name: 'no extensions here' };
    world.cardBytes = Buffer.from(JSON.stringify(card), 'utf8');
    const mutatedHash = createHash('sha256').update(world.cardBytes).digest('hex');
    const record = buildAgentOfHex({ hashHex: mutatedHash });
    world.agentOf = [record, record];
    world.extref = record;
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(false);
  });

  it('non-array capabilities.extensions fails B6', async () => {
    const world = happyWorld();
    const card = { capabilities: { extensions: { uri: 'not-an-array' } } };
    world.cardBytes = Buffer.from(JSON.stringify(card), 'utf8');
    const mutatedHash = createHash('sha256').update(world.cardBytes).digest('hex');
    const record = buildAgentOfHex({ hashHex: mutatedHash });
    world.agentOf = [record, record];
    world.extref = record;
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(false);
  });

  it('non-JSON card is INCONCLUSIVE and overall FAIL', async () => {
    const world = happyWorld();
    world.cardBytes = Buffer.from('not json {{{', 'utf8');
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(false);
    const card = verdict.identity.checks.find((check) => check.name === 'B6-agent-card');
    expect(card?.verdict).toBe('INCONCLUSIVE');
  });

  it('oversize card is INCONCLUSIVE and overall FAIL', async () => {
    const world = happyWorld();
    world.cardBytes = Buffer.alloc(MAX_CARD_BYTES + 1, 0x61);
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(false);
    const card = verdict.identity.checks.find((check) => check.name === 'B6-agent-card');
    expect(card?.verdict).toBe('INCONCLUSIVE');
  });

  it('malformed RecipientRegistry response stays informational', async () => {
    const world = happyWorld();
    world.recipients = '0x1234';
    const verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
    expect(verdict.verifiedBorrower).toBe(true);
    expect(verdict.recipientApproval.approved).toBe(true);
    expect(verdict.recipientApproval.label).toBe(null);
  });
});

describe('verifyBorrower wiring (recorded stub calls)', () => {
  it('issues the exact expected reads on the happy path', async () => {
    const world = happyWorld();
    const nodeCalls: NodeCall[] = [];
    const arcCalls: ArcCall[] = [];
    const verdict = await verifyBorrower(deps(world, [], [], nodeCalls, arcCalls), {
      wallet: WALLET,
      publicKey: KEY_04,
    });
    expect(verdict.verifiedBorrower).toBe(true);
    const stubHash = 'ff'.repeat(32);
    const agentOfCalls = nodeCalls.filter((call) => call.method === 'invokeAgentOf');
    expect(agentOfCalls.length).toBe(2);
    for (const call of agentOfCalls) {
      expect(call.tokenId).toBe(1574n);
      expect(call.contract).toEqual({ index: 12802n, subindex: 0n });
      expect(call.blockHash).toBe(stubHash);
    }
    const ownerCalls = nodeCalls.filter((call) => call.method === 'invokeOwnerOfKey');
    expect(ownerCalls.length).toBe(1);
    expect(ownerCalls[0]?.key).toEqual({
      namespace: 'eip155:5042002',
      keyType: 'secp256k1-uncompressed',
      publicKeyHex: KEY_04.toLowerCase(),
    });
    expect(ownerCalls[0]?.contract).toEqual({ index: 12801n, subindex: 0n });
    expect(ownerCalls[0]?.blockHash).toBe(stubHash);
    const extrefCalls = nodeCalls.filter((call) => call.method === 'invokeAgentByExternalReference');
    expect(extrefCalls.length).toBe(1);
    expect(extrefCalls[0]?.contract).toEqual({ index: 12802n, subindex: 0n });
    expect(extrefCalls[0]?.blockHash).toBe(stubHash);
    const expectedExtref = encodeExternalReferenceParam({
      contractIndex: 12801n,
      contractSubindex: 0n,
      key: {
        namespace: 'eip155:5042002',
        keyType: 'secp256k1-uncompressed',
        publicKeyHex: KEY_04.toLowerCase(),
      },
    });
    expect(extrefCalls[0]?.extrefHex).toBe(expectedExtref);
    expect(arcCalls.length).toBe(4);
    const walletWord = WALLET_LOWER.slice(2).padStart(64, '0');
    expect(arcCalls[0]).toEqual({
      to: '0xeC74944752Fff0f53Af5b727F288f59435C0144e',
      data: `0xe16abb17${walletWord}`,
      blockTag: 'finalized',
    });
    expect(arcCalls[1]).toEqual({
      to: '0xeC74944752Fff0f53Af5b727F288f59435C0144e',
      data: `0xefac70fe${'0'.repeat(63)}1${walletWord}`,
      blockTag: 'finalized',
    });
    expect(arcCalls[2]).toEqual({
      to: '0xf8E069B659CEAf9c68318041D727b5c482Ac6374',
      data: `0x673448dd${walletWord}`,
      blockTag: 'finalized',
    });
    expect(arcCalls[3]).toEqual({
      to: '0xf8E069B659CEAf9c68318041D727b5c482Ac6374',
      data: `0xeb820312${walletWord}`,
      blockTag: 'finalized',
    });
  });
});

describe('verifyBorrower robustness fuzz (fixed seed, offline)', () => {
  function corrupt(hexValue: string, kind: 'truncate' | 'extend' | 'zero' | 'random', rand: () => number): string {
    const clean = hexValue.startsWith('0x') ? hexValue.slice(2) : hexValue;
    const bytes = Buffer.from(clean, 'hex');
    if (kind === 'truncate') {
      return `0x${bytes.subarray(0, Math.max(1, Math.floor(bytes.length / 2))).toString('hex')}`;
    }
    if (kind === 'zero') {
      return `0x${'00'.repeat(bytes.length)}`;
    }
    const filler = Buffer.alloc(kind === 'extend' ? 32 : bytes.length);
    for (let i = 0; i < filler.length; i += 1) {
      filler[i] = Math.floor(rand() * 256);
    }
    if (kind === 'extend') {
      return `0x${Buffer.concat([bytes, filler]).toString('hex')}`;
    }
    return `0x${filler.toString('hex')}`;
  }

  const KINDS = ['truncate', 'extend', 'zero', 'random'] as const;

  it.each([['agentOf'], ['ownerOfKey'], ['extref']] as const)(
    'corrupted Concordium %s never throws and never verifies',
    async (target) => {
    for (const kind of KINDS) {
      const rand = mulberry32(0xc10a + kind.length);
      const world = happyWorld();
      const source = target === 'agentOf' ? AGENTOF_1574 : target === 'ownerOfKey' ? OWNEROFKEY : AGENTOF_1574;
      const broken = corrupt(source, kind, rand);
      if (target === 'agentOf') {
        world.agentOf = [broken, broken];
      } else if (target === 'ownerOfKey') {
        world.ownerOfKey = broken;
      } else {
        world.extref = broken;
      }
      let verdict = null;
      let threw: unknown = null;
      try {
        verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
      } catch (error) {
        threw = error;
      }
      expect(threw, `${target}/${kind} must not throw`).toBe(null);
      expect(verdict?.verifiedBorrower, `${target}/${kind} must not verify`).toBe(false);
    }
  });

  it.each([['walletToAgent'], ['isAuthorized'], ['isApproved'], ['recipients']] as const)(
    'corrupted Arc %s never throws',
    async (field) => {
      for (const kind of KINDS) {
        const rand = mulberry32(0xc10a + kind.length + field.length);
        const world = happyWorld();
        const source =
          field === 'walletToAgent'
            ? world.walletToAgent
            : field === 'isAuthorized'
              ? world.isAuthorized
              : field === 'isApproved'
                ? world.isApproved
                : world.recipients;
        world[field] = corrupt(source, kind, rand);
        let verdict = null;
        let threw: unknown = null;
        try {
          verdict = await verifyBorrower(deps(world, [], []), { wallet: WALLET, publicKey: KEY_04 });
        } catch (error) {
          threw = error;
        }
        expect(threw, `${field}/${kind} must not throw`).toBe(null);
        if (field === 'walletToAgent' || field === 'isAuthorized') {
          expect(verdict?.verifiedBorrower, `${field}/${kind} must not verify`).toBe(false);
        } else {
          expect(verdict?.verifiedBorrower, `${field}/${kind} stays informational`).toBe(true);
        }
      }
    },
  );
});
