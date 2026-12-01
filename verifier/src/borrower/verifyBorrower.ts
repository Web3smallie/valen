/**
 * Borrower verification: does a currently-valid Concordium identity stand
 * behind this exact Arc wallet, is the wallet a registered Valen agent,
 * and what is its recipient-approval state?
 *
 * Checks B1-B9 (see docs/verifier-borrower.md). Every check emits the
 * existing EvidenceRow format and fails closed. Concordium reads pin to
 * the last finalized block, Arc reads to the finalized block; both block
 * numbers are recorded on every row. Nothing here is pinned to Valen's
 * own service identity: token, account, and card values all come from
 * live reads chained off the caller's (wallet, publicKey) input.
 */
import { EvidenceCollector } from '../evidence.js';
import { aggregate } from '../report.js';
import type { CheckOutcome, Verdict, VerifierReport } from '../types.js';
import {
  AgentViewError,
  encodeExternalReferenceParam,
  parseAgentOfResponse,
  type AgentRecord,
} from '../concordium/agentView.js';
import { accountHexToBase58, encodeBadgeShortForm } from '../concordium/badge.js';
import {
  Cis8Error,
  deriveEvmAddress,
  keyXCoordinate,
  parseOwnerOfKeyResponse,
  type Cis8KeyId,
} from '../concordium/cis8.js';
import type { ConcordiumTransports } from '../concordium/node.js';
import { CardFetchError, assertPinnedHttpsUrl, fetchCard, type FetchFunction } from '../card/fetch.js';
import type { ArcReads } from '../arc/contracts.js';
import { BORROWER_LIMITS, BORROWER_RUN } from './constants.js';
import {
  BorrowerInputError,
  assertOnCurve,
  capUntrustedText,
  decodeBool,
  decodeRecipients,
  decodeUint256,
  eip55Checksum,
  encodeAddressCall,
  encodeUintAddressCall,
  normalizeBorrowerKey,
  normalizeWallet,
  type UntrustedText,
} from './encoding.js';

export interface BorrowerRunInput {
  readonly wallet: string;
  readonly publicKey: string;
}

export interface BorrowerDependencies {
  readonly concordium: ConcordiumTransports;
  readonly arc: ArcReads;
  readonly fetchFn?: FetchFunction;
}

export interface BorrowerIdentityPart {
  readonly verdict: Verdict;
  readonly checks: readonly CheckOutcome[];
}

export interface BorrowerAgentPart {
  readonly verdict: Verdict;
  readonly agentId: string | null;
  readonly checks: readonly CheckOutcome[];
}

export interface BorrowerApprovalPart {
  /** Informational only: never contributes to verifiedBorrower. */
  readonly approved: boolean | null;
  readonly label: UntrustedText | null;
  readonly categoryHex: string | null;
  readonly checks: readonly CheckOutcome[];
}

export interface BorrowerVerdict {
  readonly verifiedBorrower: boolean;
  readonly identity: BorrowerIdentityPart;
  readonly valenAgent: BorrowerAgentPart;
  readonly recipientApproval: BorrowerApprovalPart;
  readonly operatorAccount: string | null;
  readonly tokenId: string | null;
  readonly cardHash: string | null;
  readonly concordiumBlock: string | null;
  readonly arcBlock: string | null;
  readonly limits: readonly string[];
}

function shortVerdict(ok: boolean): Verdict {
  return ok ? 'PASS' : 'FAIL';
}

function transportMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 160) : 'transport error';
}

export async function verifyBorrower(
  deps: BorrowerDependencies,
  input: BorrowerRunInput,
): Promise<BorrowerVerdict> {
  const pins = BORROWER_RUN;
  const identityChecks: CheckOutcome[] = [];
  const agentChecks: CheckOutcome[] = [];
  const approvalChecks: CheckOutcome[] = [];
  let operatorAccount: string | null = null;
  let tokenId: string | null = null;
  let cardHash: string | null = null;
  let concordiumBlock: string | null = null;
  let arcBlock: string | null = null;
  let agentId: string | null = null;

  const finish = (): BorrowerVerdict => {
    const identityReport: VerifierReport = aggregate(identityChecks);
    const agentReport: VerifierReport = aggregate(agentChecks);
    const identityOk = identityReport.verdict === 'PASS';
    const agentOk = agentChecks.length > 0 && agentReport.verdict === 'PASS';
    return {
      verifiedBorrower: identityOk && agentOk,
      identity: { verdict: identityReport.verdict, checks: [...identityChecks] },
      valenAgent: { verdict: agentReport.verdict, agentId, checks: [...agentChecks] },
      recipientApproval: {
        approved: approvalApproved,
        label: approvalLabel,
        categoryHex: approvalCategory,
        checks: [...approvalChecks],
      },
      operatorAccount,
      tokenId,
      cardHash,
      concordiumBlock,
      arcBlock,
      limits: BORROWER_LIMITS,
    };
  };
  let approvalApproved: boolean | null = null;
  let approvalLabel: UntrustedText | null = null;
  let approvalCategory: string | null = null;

  // B1: chain gate. Nothing else runs unless the chain id is exact.
  const gate = new EvidenceCollector('B1-chain-id', 'eth_chainId', deps.arc.endpoint);
  let chainId: number | null = null;
  try {
    chainId = await deps.arc.getChainId();
  } catch (error) {
    gate.row({ block: 'n/a', raw: transportMessage(error), derived: 'chain id unreadable', verdict: 'INCONCLUSIVE' });
    identityChecks.push(gate.finish());
    return finish();
  }
  gate.row({
    block: 'n/a',
    raw: `chainId=${chainId}`,
    derived: `expected=${pins.arc.chainId}`,
    verdict: shortVerdict(chainId === pins.arc.chainId),
  });
  identityChecks.push(gate.finish());
  if (chainId !== pins.arc.chainId) {
    return finish();
  }

  // B2: offline key/wallet validation (no transport).
  const keyCheck = new EvidenceCollector('B2-key-derivation', 'local validation', 'none (offline)');
  let normalizedKey = '';
  let normalizedWallet = '';
  try {
    normalizedKey = normalizeBorrowerKey(input.publicKey);
    normalizedWallet = normalizeWallet(input.wallet);
    assertOnCurve(normalizedKey);
    keyCheck.row({
      block: 'n/a',
      raw: `key ${normalizedKey.length / 2} bytes, 04-prefixed`,
      derived: 'on-curve secp256k1 point',
      verdict: 'PASS',
    });
  } catch (error) {
    keyCheck.row({
      block: 'n/a',
      raw: error instanceof Error ? error.message.slice(0, 160) : 'invalid input',
      derived: 'input rejected before any chain read',
      verdict: 'FAIL',
    });
    identityChecks.push(keyCheck.finish());
    return finish();
  }
  const body = input.wallet.slice(2);
  if (/[a-f]/.test(body) && /[A-F]/.test(body)) {
    const checksumOk = eip55Checksum(body.toLowerCase()) === body;
    keyCheck.row({
      block: 'n/a',
      raw: `input wallet: ${input.wallet}`,
      derived: checksumOk ? 'mixed-case input carries a valid EIP-55 checksum' : 'EIP-55 checksum mismatch',
      verdict: shortVerdict(checksumOk),
    });
    if (!checksumOk) {
      identityChecks.push(keyCheck.finish());
      return finish();
    }
  }
  let derived = '';
  try {
    derived = deriveEvmAddress(normalizedKey);
  } catch (error) {
    keyCheck.row({
      block: 'n/a',
      raw: transportMessage(error),
      derived: 'address derivation failed',
      verdict: 'FAIL',
    });
    identityChecks.push(keyCheck.finish());
    return finish();
  }
  const derivationOk = derived.toLowerCase() === normalizedWallet.toLowerCase();
  keyCheck.row({
    block: 'n/a',
    raw: `derived=${derived}`,
    derived: `wallet=${normalizedWallet} -> ${derivationOk ? 'MATCH' : 'MISMATCH'}`,
    verdict: shortVerdict(derivationOk),
  });
  identityChecks.push(keyCheck.finish());
  if (!derivationOk) {
    return finish();
  }
  const keyId: Cis8KeyId = {
    namespace: pins.concordium.namespace,
    keyType: pins.concordium.keyType,
    publicKeyHex: normalizedKey,
  };
  const expectedX = keyXCoordinate(normalizedKey);

  // Pin Concordium reads to the last finalized block.
  let finalizedHash = '';
  try {
    const finalized = await deps.concordium.getFinalizedBlock();
    finalizedHash = finalized.hash;
    concordiumBlock = `finalized #${finalized.height}`;
  } catch (error) {
    const collector = new EvidenceCollector('B3-cis8-binding', 'consensus status', deps.concordium.endpoint);
    collector.row({
      block: 'unknown',
      raw: transportMessage(error),
      derived: 'cannot pin reads to a finalized block',
      verdict: 'INCONCLUSIVE',
    });
    identityChecks.push(collector.finish());
    await runArcRegistryChecks();
    return finish();
  }

  // B3: CIS-8 binding must exist, be Active, and carry the expected scheme.
  const bindingCollector = new EvidenceCollector('B3-cis8-binding', 'CIS-8.ownerOfKey', deps.concordium.endpoint);
  let bindingOwnerHex = '';
  try {
    const raw = await deps.concordium.invokeOwnerOfKey(
      { index: pins.concordium.cis8Contract.index, subindex: pins.concordium.cis8Contract.subindex },
      keyId,
      finalizedHash,
    );
    const parsed = parseOwnerOfKeyResponse(raw);
    if (!parsed.found) {
      bindingCollector.row({
        block: concordiumBlock as string,
        raw: 'ownerOfKey: absent (0x00)',
        derived: 'no binding for this key',
        verdict: 'FAIL',
      });
      identityChecks.push(bindingCollector.finish());
      await runArcRegistryChecks();
      return finish();
    }
    const activeOk = parsed.status === 'Active';
    const schemeOk = parsed.proofScheme === pins.concordium.scheme;
    const keyOk = keyXCoordinate(parsed.publicKeyHex) === expectedX;
    // The parser records trailing bytes but tolerates them; this check
    // does not: any byte past the record end is a FAIL (exact-consumption
    // policy for borrower bindings).
    const exactOk = parsed.trailingHex === '';
    bindingCollector.row({
      block: concordiumBlock as string,
      raw: `owner=${parsed.ownerHex} status=${parsed.status} scheme=${parsed.proofScheme}`,
      derived: `active=${String(activeOk)} scheme=${String(schemeOk)} key=${String(keyOk)} exact=${String(exactOk)}`,
      verdict: shortVerdict(activeOk && schemeOk && keyOk && exactOk),
    });
    if (!activeOk || !schemeOk || !keyOk || !exactOk) {
      identityChecks.push(bindingCollector.finish());
      await runArcRegistryChecks();
      return finish();
    }
    bindingOwnerHex = parsed.ownerHex;
  } catch (error) {
    bindingCollector.row({
      block: concordiumBlock as string,
      raw: transportMessage(error),
      derived: error instanceof Cis8Error ? 'binding record malformed' : 'binding unreadable',
      verdict: error instanceof Cis8Error ? 'FAIL' : 'INCONCLUSIVE',
    });
    identityChecks.push(bindingCollector.finish());
    await runArcRegistryChecks();
    return finish();
  }
  identityChecks.push(bindingCollector.finish());
  try {
    operatorAccount = accountHexToBase58(bindingOwnerHex);
  } catch {
    const collector = new EvidenceCollector('B3-cis8-binding', 'owner account decode', 'none (offline)');
    collector.row({
      block: concordiumBlock as string,
      raw: `owner hex: ${bindingOwnerHex.slice(0, 32)}...`,
      derived: 'not valid account bytes',
      verdict: 'FAIL',
    });
    identityChecks.push(collector.finish());
    await runArcRegistryChecks();
    return finish();
  }

  // B4: reverse lookup must resolve the key to a token.
  const reverseCollector = new EvidenceCollector(
    'B4-reverse-lookup',
    'CIS-8004.agentByExternalReference',
    deps.concordium.endpoint,
  );
  try {
    const extrefHex = encodeExternalReferenceParam({
      contractIndex: pins.concordium.cis8Contract.index,
      contractSubindex: pins.concordium.cis8Contract.subindex,
      key: keyId,
    });
    const raw = await deps.concordium.invokeAgentByExternalReference(
      { index: pins.concordium.cis8004Contract.index, subindex: pins.concordium.cis8004Contract.subindex },
      extrefHex,
      finalizedHash,
    );
    const parsed = parseAgentOfResponse(raw);
    if (!parsed.found) {
      reverseCollector.row({
        block: concordiumBlock as string,
        raw: 'reverse lookup: absent (0x00)',
        derived: 'no agent references this key',
        verdict: 'FAIL',
      });
      identityChecks.push(reverseCollector.finish());
      await runArcRegistryChecks();
      return finish();
    }
    tokenId = parsed.tokenId.toString();
    reverseCollector.row({
      block: concordiumBlock as string,
      raw: `token=${tokenId}`,
      derived: 'key resolves to an agent',
      verdict: 'PASS',
    });
  } catch (error) {
    reverseCollector.row({
      block: concordiumBlock as string,
      raw: transportMessage(error),
      derived: error instanceof AgentViewError ? 'reverse record malformed' : 'reverse lookup unreadable',
      verdict: error instanceof AgentViewError ? 'FAIL' : 'INCONCLUSIVE',
    });
    identityChecks.push(reverseCollector.finish());
    await runArcRegistryChecks();
    return finish();
  }
  identityChecks.push(reverseCollector.finish());

  // B5: agent record must be Active, owned by A, with URI + hash + this extref.
  const agentCollector = new EvidenceCollector('B5-agent-record', 'CIS-8004.agentOf', deps.concordium.endpoint);
  let record: AgentRecord | null = null;
  let firstRaw = '';
  try {
    firstRaw = await deps.concordium.invokeAgentOf(
      { index: pins.concordium.cis8004Contract.index, subindex: pins.concordium.cis8004Contract.subindex },
      BigInt(tokenId as string),
      finalizedHash,
    );
    const parsed = parseAgentOfResponse(firstRaw);
    if (!parsed.found) {
      agentCollector.row({
        block: concordiumBlock as string,
        raw: `agentOf(${tokenId}): absent`,
        derived: 'reverse lookup disagrees with direct read',
        verdict: 'FAIL',
      });
      identityChecks.push(agentCollector.finish());
      await runArcRegistryChecks();
      return finish();
    }
    record = parsed;
  } catch (error) {
    agentCollector.row({
      block: concordiumBlock as string,
      raw: transportMessage(error),
      derived: error instanceof AgentViewError ? 'agent record malformed' : 'agent record unreadable',
      verdict: error instanceof AgentViewError ? 'FAIL' : 'INCONCLUSIVE',
    });
    identityChecks.push(agentCollector.finish());
    await runArcRegistryChecks();
    return finish();
  }
  if (record.trailingNote.length > 0) {
    agentCollector.note(record.trailingNote);
  }
  const agent = record as AgentRecord;
  let statusOk = false;
  let ownerOk = false;
  let uriOk = false;
  let hashOk = false;
  let extrefOk = false;
  try {
    statusOk = agent.status === 'Active';
    ownerOk = agent.ownerHex.toLowerCase() === bindingOwnerHex.toLowerCase();
    uriOk = agent.agentUri !== null && agent.agentUri.length > 0;
    hashOk = agent.metadataHashHex !== null && /^[0-9a-f]{64}$/i.test(agent.metadataHashHex);
    const extref = agent.externalReference;
    extrefOk =
      extref !== null &&
      extref.contractIndex === pins.concordium.cis8Contract.index &&
      extref.contractSubindex === pins.concordium.cis8Contract.subindex &&
      keyXCoordinate(extref.key.publicKeyHex) === expectedX;
    agentCollector.row({
      block: concordiumBlock as string,
      raw: `status=${agent.status} owner=${agent.ownerHex.slice(0, 16)}...`,
      derived: `active=${String(statusOk)} ownerMatch=${String(ownerOk)}`,
      verdict: shortVerdict(statusOk && ownerOk),
    });
    agentCollector.row({
      block: concordiumBlock as string,
      raw: `uri=${agent.agentUri ?? 'missing'} hash=${agent.metadataHashHex?.slice(0, 16) ?? 'missing'}...`,
      derived: `uriPresent=${String(uriOk)} hashPresent=${String(hashOk)}`,
      verdict: shortVerdict(uriOk && hashOk),
    });
    agentCollector.row({
      block: concordiumBlock as string,
      raw:
        extref === null
          ? 'extref: missing'
          : `extref: ${extref.contractIndex.toString()},${extref.contractSubindex.toString()} key=${keyXCoordinate(extref.key.publicKeyHex).slice(0, 16)}...`,
      derived: extrefOk ? 'points at this CIS-8 key' : 'MISMATCH or missing',
      verdict: shortVerdict(extrefOk),
    });
  } catch (error) {
    // Chain-derived key bytes failed to decode: definitive evidence
    // against the binding, never a transport gap.
    agentCollector.row({
      block: concordiumBlock as string,
      raw: error instanceof Error ? error.message.slice(0, 160) : 'extref key undecodable',
      derived: 'on-chain extref key data malformed',
      verdict: 'FAIL',
    });
  }
  identityChecks.push(agentCollector.finish());
  if (!statusOk || !ownerOk || !uriOk || !hashOk || !extrefOk) {
    await runArcRegistryChecks();
    return finish();
  }
  cardHash = (agent.metadataHashHex as string).toLowerCase();

  // B6: fetch the card, verify hash + badge block against chain values.
  const cardCollector = new EvidenceCollector('B6-agent-card', 'agent_uri HTTPS fetch', agent.agentUri as string);
  let cardJson: unknown = null;
  try {
    assertPinnedHttpsUrl(agent.agentUri as string);
  } catch (error) {
    cardCollector.row({
      block: 'n/a (web)',
      raw: `agent_uri: ${(agent.agentUri as string).slice(0, 120)}`,
      derived: error instanceof Error ? error.message.slice(0, 160) : 'URL policy violation',
      verdict: 'FAIL',
    });
    identityChecks.push(cardCollector.finish());
    await runArcRegistryChecks();
    return finish();
  }
  try {
    const fetched = await fetchCard(agent.agentUri as string, deps.fetchFn);
    const hashMatches = fetched.sha256Hex.toLowerCase() === cardHash;
    cardCollector.row({
      block: 'n/a (web)',
      raw: `http 200, ${fetched.bytes.length} bytes, sha256 ${fetched.sha256Hex.slice(0, 32)}...`,
      derived: `on-chain hash match=${String(hashMatches)}`,
      verdict: shortVerdict(hashMatches),
    });
    if (!hashMatches) {
      identityChecks.push(cardCollector.finish());
      await runArcRegistryChecks();
      return finish();
    }
    cardJson = fetched.json;
  } catch (error) {
    cardCollector.row({
      block: 'n/a (web)',
      raw: error instanceof Error ? error.message.slice(0, 160) : 'fetch failed',
      derived: error instanceof CardFetchError ? 'card unavailable or rejected by policy' : 'fetch failed',
      verdict: 'INCONCLUSIVE',
    });
    identityChecks.push(cardCollector.finish());
    await runArcRegistryChecks();
    return finish();
  }
  const badgeCollector = new EvidenceCollector('B6-card-badge', 'card JSON vs chain', 'card + chain record');
  try {
    const shortForm = encodeBadgeShortForm(
      pins.concordium.cis8004Contract.index,
      pins.concordium.cis8004Contract.subindex,
      BigInt(tokenId as string),
    );
    const expectedTokenAddress = `ccd:${pins.concordium.genesisPrefix}/cis-2:${shortForm}`;
    const expectedOwner = `ccd:${pins.concordium.genesisPrefix}:${operatorAccount as string}`;
    const card = cardJson as Record<string, unknown>;
    const extensions = (card['capabilities'] as Record<string, unknown> | undefined)?.['extensions'];
    if (!Array.isArray(extensions)) {
      throw new Error('capabilities.extensions is not an array');
    }
    const badge = (extensions as Array<Record<string, unknown>>).find(
      (entry) => entry['uri'] === pins.concordium.badgeExtensionUri,
    );
    if (!badge) {
      throw new Error('concordium badge extension missing');
    }
    const params = badge['params'] as Record<string, unknown>;
    const tokenOk = params['tokenAddress'] === expectedTokenAddress;
    const ownerField = params['owner'] as Record<string, unknown> | undefined;
    const ownerOkCard = ownerField?.['account'] === expectedOwner;
    const extrefField = params['externalReference'] as Record<string, unknown> | undefined;
    const badgeKey = extrefField?.['publicKey'];
    const keyOk = typeof badgeKey === 'string' && keyXCoordinate(badgeKey) === expectedX;
    badgeCollector.row({
      block: 'n/a',
      raw: `tokenAddress match=${String(tokenOk)} owner match=${String(ownerOkCard)} key match=${String(keyOk)}`,
      derived: 'all three badge fields must equal chain values',
      verdict: shortVerdict(tokenOk && ownerOkCard && keyOk),
    });
    if (!tokenOk || !ownerOkCard || !keyOk) {
      identityChecks.push(cardCollector.finish(), badgeCollector.finish());
      await runArcRegistryChecks();
      return finish();
    }
  } catch (error) {
    badgeCollector.row({
      block: 'n/a',
      raw: error instanceof Error ? error.message.slice(0, 160) : 'badge unreadable',
      derived: 'badge block missing or malformed',
      verdict: 'FAIL',
    });
    identityChecks.push(cardCollector.finish(), badgeCollector.finish());
    await runArcRegistryChecks();
    return finish();
  }
  identityChecks.push(cardCollector.finish(), badgeCollector.finish());

  // Arc registry checks run whenever the chain gate passed.
  await runArcRegistryChecks();

  // B9: TOCTOU re-read at the same finalized block.
  const toctou = new EvidenceCollector('B9-toctou', 'CIS-8004.agentOf re-read', deps.concordium.endpoint);
  try {
    const reread = await deps.concordium.invokeAgentOf(
      { index: pins.concordium.cis8004Contract.index, subindex: pins.concordium.cis8004Contract.subindex },
      BigInt(tokenId as string),
      finalizedHash,
    );
    const identical = reread === firstRaw;
    toctou.row({
      block: concordiumBlock as string,
      raw: `first=${firstRaw.slice(0, 32)}... second=${reread.slice(0, 32)}...`,
      derived: identical ? 'identical' : 'CHANGED DURING RUN',
      verdict: shortVerdict(identical),
    });
  } catch (error) {
    toctou.row({
      block: concordiumBlock as string,
      raw: transportMessage(error),
      derived: 're-read unavailable',
      verdict: 'INCONCLUSIVE',
    });
  }
  identityChecks.push(toctou.finish());
  return finish();

  async function runArcRegistryChecks(): Promise<void> {
    if (agentChecks.length > 0 || approvalChecks.length > 0) {
      return;
    }
    let finalizedNumber: bigint;
    try {
      finalizedNumber = await deps.arc.getFinalizedBlockNumber();
    } catch (error) {
      const collector = new EvidenceCollector('B7-agent-registry', 'eth_getBlock(finalized)', deps.arc.endpoint);
      collector.row({
        block: 'unknown',
        raw: transportMessage(error),
        derived: 'finalized block unreadable',
        verdict: 'INCONCLUSIVE',
      });
      agentChecks.push(collector.finish());
      return;
    }
    const label = `finalized #${finalizedNumber.toString()}`;
    arcBlock = label;
    // B7: registered + authorized.
    const registry = new EvidenceCollector('B7-agent-registry', 'AgentRegistry views', deps.arc.endpoint);
    try {
      const idReturn = await deps.arc.call(
        pins.arc.agentRegistry,
        encodeAddressCall(pins.selectors.walletToAgent, normalizedWallet),
        'finalized',
      );
      const id = decodeUint256(idReturn);
      const registered = id !== 0n;
      registry.row({
        block: label,
        raw: `walletToAgent=${id.toString()}`,
        derived: registered ? 'wallet is registered' : 'wallet NOT registered (id 0)',
        verdict: shortVerdict(registered),
      });
      if (!registered) {
        agentChecks.push(registry.finish());
      } else {
        agentId = id.toString();
        const authReturn = await deps.arc.call(
          pins.arc.agentRegistry,
          encodeUintAddressCall(pins.selectors.isAuthorizedWallet, id, normalizedWallet),
          'finalized',
        );
        const authorized = decodeBool(authReturn);
        registry.row({
          block: label,
          raw: `isAuthorizedWallet(${id.toString()})=${String(authorized)}`,
          derived: authorized ? 'wallet authorized for its agent' : 'wallet NOT authorized',
          verdict: shortVerdict(authorized),
        });
        agentChecks.push(registry.finish());
      }
    } catch (error) {
      registry.row({
        block: label,
        raw: transportMessage(error),
        derived: error instanceof BorrowerInputError ? 'malformed contract response' : 'registry unreadable',
        verdict: error instanceof BorrowerInputError ? 'FAIL' : 'INCONCLUSIVE',
      });
      agentChecks.push(registry.finish());
    }
    // B8: approval state, informational only.
    const approval = new EvidenceCollector('B8-recipient-approval', 'RecipientRegistry views', deps.arc.endpoint);
    try {
      const approvedReturn = await deps.arc.call(
        pins.arc.recipientRegistry,
        encodeAddressCall(pins.selectors.isApproved, normalizedWallet),
        'finalized',
      );
      const approved = decodeBool(approvedReturn);
      approvalApproved = approved;
      const recordReturn = await deps.arc.call(
        pins.arc.recipientRegistry,
        encodeAddressCall(pins.selectors.recipients, normalizedWallet),
        'finalized',
      );
      const record = decodeRecipients(recordReturn);
      approvalCategory = record.categoryHex;
      approvalLabel = capUntrustedText(record.label);
      approval.row({
        block: label,
        raw: `isApproved=${String(approved)}`,
        derived: 'informational only; excluded from verdict',
        verdict: 'INCONCLUSIVE',
      });
    } catch (error) {
      approval.row({
        block: label,
        raw: transportMessage(error),
        derived: 'informational only; registry unreadable',
        verdict: 'INCONCLUSIVE',
      });
    }
    approvalChecks.push(approval.finish());
  }
}
