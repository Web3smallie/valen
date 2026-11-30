/**
 * Borrower-side CIS-8 external-key binding preparation (P1a).
 *
 * Prepares (but NEVER submits) the binding between the borrower's
 * independently issued Concordium account and the borrower's Arc
 * Testnet EOA public key. Like the Valen service binding, CIS-8 binds
 * an EXTERNAL KEY, not an account or a contract: the on-chain record
 * will assert that the borrower Concordium account controls a
 * secp256k1 public key, proven by a personal-sign signature from that
 * key over the canonical message.
 *
 * This module is PURE and OFFLINE: canonical bytes, digests, and
 * transaction parameters only. It never signs, never submits, never
 * touches the network, and never substitutes the Valen service
 * account or key — every input is validated against the pinned
 * borrower identities below and anything else rejects.
 *
 * Reuse (existing modules are called, never modified):
 * - buildCis8CanonicalBytes / ethereumPersonalSignDigest (valenBinding.ts):
 *   the exact canonical message format and EIP-191 digest.
 * - buildValenBindingKeyId (valenBinding.ts): 65-byte uncompressed
 *   secp256k1 format + on-curve validation. The name is historical;
 *   the check itself is key-generic.
 * - encodeExternalKeyId / deriveEvmAddress (cis8.ts): key-id wire
 *   encoding and local EVM address re-derivation.
 * - CONCORDIUM_TESTNET_POLICY (config.ts): contract instances + genesis.
 *
 * Error codes reuse the existing VerificationFailureCode union (types.ts
 * must not be edited): CIS8_* for key/namespace/scheme problems,
 * EVM_DERIVATION_MISMATCH for address/recovery mismatches, and
 * VALEN_BINDING_INPUT_INVALID (historical name; detail text always says
 * "borrower") for malformed borrower inputs.
 */

import { AccountAddress } from '@concordium/web-sdk';
import { hashMessage, recoverAddress } from 'viem';
import { CONCORDIUM_TESTNET_POLICY } from './config.js';
import { deriveEvmAddress, encodeExternalKeyId, type ExternalKeyId } from './cis8.js';
import {
  buildCis8CanonicalBytes,
  buildValenBindingKeyId,
  ethereumPersonalSignDigest,
} from './valenBinding.js';
import { ConcordiumError, type ConcordiumAccount, type EvmAddress } from './types.js';

/** Borrower's independently issued Concordium identity account (supplied). */
export const BORROWER_CONCORDIUM_ACCOUNT =
  '4Umdpy5fZUi3JQr21GUS4tap1AThci6z9n6gbsRYrtxzE8q1Ls' as ConcordiumAccount;

/** Borrower's Arc Testnet EOA (supplied; re-derived from the key, never trusted blindly). */
export const BORROWER_ARC_WALLET = '0x786d491Fb520F3D9D9c7e62156C879fe52d6921E' as EvmAddress;

/** Supplied 64-byte X/Y coordinates as 128 hex chars (no prefix). */
export const BORROWER_PUBLIC_KEY_XY =
  '0cc033e6dbe939d0ae9d70c14c288d74a07055ed80f19d2d1cf2c5993c5fec04abba511215a06001bd9e9686fc2c8d09b15e4540f2cce34b2ed3a8e0e633e065';

/** Canonical SEC1 uncompressed form: 04 prefix + X/Y (130 hex chars). */
export const BORROWER_PUBLIC_KEY_UNCOMPRESSED = `04${BORROWER_PUBLIC_KEY_XY}`;

export const BORROWER_CIS8_NAMESPACE = 'eip155:5042002';
export const BORROWER_CIS8_KEY_TYPE = 'secp256k1-uncompressed';
export const BORROWER_CIS8_PROOF_SCHEME = 'ethereum-personal-sign';

/** Expected canonical message size (same shape as the Valen service message). */
export const BORROWER_CANONICAL_MESSAGE_BYTES = 255;

/** personal-sign ECDSA signature size. */
export const BORROWER_SIGNATURE_BYTES = 65;

/**
 * Valen service account: explicitly FORBIDDEN here. The generic pin check
 * below would reject it anyway; this guard exists so an attempted service
 * reuse fails with an unmistakable message instead of a generic mismatch.
 * (The excluded operator-B account needs no special case: it matches no
 * borrower pin and is rejected by the same generic check, with zero
 * reliance on its value.)
 */
const FORBIDDEN_SERVICE_ACCOUNT =
  '4JnNAPh8mrS2BF2wcaB9Cdp83JscgvXuboxoUnnxesv39kcrCR' as ConcordiumAccount;

function assertBorrowerAccount(account: string): asserts account is ConcordiumAccount {
  if (account === FORBIDDEN_SERVICE_ACCOUNT) {
    throw new ConcordiumError(
      'VALEN_BINDING_INPUT_INVALID',
      'borrower binding refusing Valen service account: use the borrower account',
    );
  }
  if (account !== BORROWER_CONCORDIUM_ACCOUNT) {
    throw new ConcordiumError('VALEN_BINDING_INPUT_INVALID', 'borrower Concordium account mismatch');
  }
}

function assertBorrowerKeyId(key: ExternalKeyId): void {
  if (key.namespace !== BORROWER_CIS8_NAMESPACE) {
    throw new ConcordiumError('CIS8_NAMESPACE_REJECTED', `borrower key namespace: ${key.namespace}`);
  }
  if (key.keyType !== BORROWER_CIS8_KEY_TYPE) {
    throw new ConcordiumError('CIS8_KEYTYPE_REJECTED', `borrower key type: ${key.keyType}`);
  }
  if (key.publicKeyHex.toLowerCase() !== BORROWER_PUBLIC_KEY_UNCOMPRESSED.toLowerCase()) {
    throw new ConcordiumError('CIS8_KEY_MALFORMED', 'borrower public key mismatch');
  }
}

/**
 * Normalize the supplied borrower key to canonical SEC1 uncompressed form.
 * Accepts ONLY the 64-byte X/Y form (128 hex chars, optional 0x): the 04
 * prefix is added exactly once. Already-prefixed (130-hex) input is
 * REJECTED rather than passed through — accepting both forms would make a
 * double prefix a silent corruption instead of a loud error.
 */
export function normalizeBorrowerKey(suppliedKeyHex: string): string {
  const clean =
    suppliedKeyHex.startsWith('0x') || suppliedKeyHex.startsWith('0X')
      ? suppliedKeyHex.slice(2)
      : suppliedKeyHex;
  if (clean.length === 130 && /^04[0-9a-fA-F]{128}$/.test(clean)) {
    throw new ConcordiumError(
      'CIS8_KEY_MALFORMED',
      'already-prefixed key rejected: supply the 64-byte X/Y form without 04 (refusing to double-prefix)',
    );
  }
  if (!/^[0-9a-fA-F]{128}$/.test(clean)) {
    throw new ConcordiumError('CIS8_KEY_MALFORMED', 'expected 64-byte X/Y public key (128 hex chars)');
  }
  return `04${clean.toLowerCase()}`;
}

/**
 * Build the borrower's CIS-8 key identifier. Normalizes the supplied X/Y
 * form, validates it is a secp256k1 curve point (via the existing
 * validator), and pins it to the exact borrower key — any other valid
 * key, including Valen's service key, rejects.
 */
export function buildBorrowerBindingKeyId(suppliedKeyHex: string): ExternalKeyId {
  const normalized = normalizeBorrowerKey(suppliedKeyHex);
  const keyId = buildValenBindingKeyId(normalized);
  assertBorrowerKeyId(keyId);
  return keyId;
}

/**
 * Build the borrower's canonical CIS-8 message bytes (hex, no 0x) using
 * the exact field order and encoding of the existing Valen
 * implementation. Inputs are explicit and pinned: the Valen service
 * account, any other account, and any other key all reject.
 */
export function buildBorrowerCanonicalBytes(account: string, key: ExternalKeyId): string {
  assertBorrowerAccount(account);
  assertBorrowerKeyId(key);
  const policy = CONCORDIUM_TESTNET_POLICY;
  const canonicalHex = buildCis8CanonicalBytes({
    concordiumAccount: account as ConcordiumAccount,
    contractIndex: policy.cis8ContractIndex,
    contractSubindex: policy.cis8ContractSubindex,
    genesisHashHex: policy.genesisHashHex,
    key,
    proofScheme: BORROWER_CIS8_PROOF_SCHEME,
  });
  if (canonicalHex.length !== BORROWER_CANONICAL_MESSAGE_BYTES * 2) {
    throw new ConcordiumError(
      'VALEN_BINDING_INPUT_INVALID',
      `borrower canonical message is ${canonicalHex.length / 2} bytes, expected ${BORROWER_CANONICAL_MESSAGE_BYTES}`,
    );
  }
  return canonicalHex;
}

export interface ParsedBorrowerMessage {
  readonly byteLength: number;
  readonly accountHex: string;
  readonly accountBase58: string;
  readonly contractIndex: bigint;
  readonly contractSubindex: bigint;
  readonly genesisHashHex: string;
  readonly namespace: string;
  readonly namespaceRepeat: string;
  readonly keyType: string;
  readonly publicKeyHex: string;
  readonly proofScheme: string;
}

function takeString(view: Buffer, offset: number, what: string): { text: string; next: number } {
  if (offset + 4 > view.length) {
    throw new ConcordiumError('VALEN_BINDING_INPUT_INVALID', `borrower message truncated (${what}.length)`);
  }
  const length = view.readUInt32LE(offset);
  if (offset + 4 + length > view.length) {
    throw new ConcordiumError('VALEN_BINDING_INPUT_INVALID', `borrower message truncated (${what})`);
  }
  return { text: view.subarray(offset + 4, offset + 4 + length).toString('utf8'), next: offset + 4 + length };
}

/**
 * Parse canonical bytes back into fields, enforcing the exact 255-byte
 * shape. Every field is validated against the borrower pins, and the
 * embedded account bytes are re-encoded to base58 and compared to the
 * borrower account — a wrong-account message rejects even if the
 * length happens to match.
 */
export function parseBorrowerCanonicalMessage(canonicalHex: string): ParsedBorrowerMessage {
  const clean = canonicalHex.startsWith('0x') || canonicalHex.startsWith('0X') ? canonicalHex.slice(2) : canonicalHex;
  if (!/^[0-9a-fA-F]*$/.test(clean) || clean.length % 2 !== 0) {
    throw new ConcordiumError('VALEN_BINDING_INPUT_INVALID', 'borrower message: not even-length hex');
  }
  const view = Buffer.from(clean, 'hex');
  if (view.length !== BORROWER_CANONICAL_MESSAGE_BYTES) {
    throw new ConcordiumError(
      'VALEN_BINDING_INPUT_INVALID',
      `borrower message is ${view.length} bytes, expected ${BORROWER_CANONICAL_MESSAGE_BYTES}`,
    );
  }
  const prefix = view.subarray(0, 18).toString('utf8');
  if (prefix !== 'CIS-8/v1/canonical') {
    throw new ConcordiumError('VALEN_BINDING_INPUT_INVALID', 'borrower message: bad domain prefix');
  }
  const accountHex = view.subarray(18, 50).toString('hex');
  let accountBase58: string;
  try {
    const bytes = new Uint8Array(view.subarray(18, 50));
    const buffer = new ArrayBuffer(32);
    new Uint8Array(buffer).set(bytes);
    accountBase58 = AccountAddress.fromBuffer(buffer).address;
  } catch {
    throw new ConcordiumError('VALEN_BINDING_INPUT_INVALID', 'borrower message: account bytes malformed');
  }
  if (accountBase58 !== BORROWER_CONCORDIUM_ACCOUNT) {
    throw new ConcordiumError('VALEN_BINDING_INPUT_INVALID', 'borrower message embeds the wrong account');
  }
  const contractIndex = view.readBigUInt64LE(50);
  const contractSubindex = view.readBigUInt64LE(58);
  const policy = CONCORDIUM_TESTNET_POLICY;
  if (contractIndex !== policy.cis8ContractIndex || contractSubindex !== policy.cis8ContractSubindex) {
    throw new ConcordiumError('VALEN_BINDING_INPUT_INVALID', 'borrower message: wrong contract instance');
  }
  const genesisHashHex = view.subarray(66, 98).toString('hex');
  if (genesisHashHex !== policy.genesisHashHex.toLowerCase()) {
    throw new ConcordiumError('VALEN_BINDING_INPUT_INVALID', 'borrower message: wrong genesis anchor');
  }
  const namespace = takeString(view, 98, 'namespace');
  const namespaceRepeat = takeString(view, namespace.next, 'namespaceRepeat');
  const keyType = takeString(view, namespaceRepeat.next, 'keyType');
  if (namespace.text !== BORROWER_CIS8_NAMESPACE || namespaceRepeat.text !== BORROWER_CIS8_NAMESPACE) {
    throw new ConcordiumError('CIS8_NAMESPACE_REJECTED', 'borrower message: namespace mismatch');
  }
  if (keyType.text !== BORROWER_CIS8_KEY_TYPE) {
    throw new ConcordiumError('CIS8_KEYTYPE_REJECTED', 'borrower message: key type mismatch');
  }
  let offset = keyType.next;
  if (offset + 4 > view.length) {
    throw new ConcordiumError('VALEN_BINDING_INPUT_INVALID', 'borrower message truncated (key.length)');
  }
  const keyLength = view.readUInt32LE(offset);
  offset += 4;
  if (keyLength !== 65 || offset + keyLength > view.length) {
    throw new ConcordiumError('VALEN_BINDING_INPUT_INVALID', 'borrower message: key field malformed');
  }
  const publicKeyHex = view.subarray(offset, offset + keyLength).toString('hex');
  offset += keyLength;
  if (publicKeyHex !== BORROWER_PUBLIC_KEY_UNCOMPRESSED.toLowerCase()) {
    throw new ConcordiumError('CIS8_KEY_MALFORMED', 'borrower message embeds the wrong key');
  }
  const proofScheme = takeString(view, offset, 'proofScheme');
  if (proofScheme.text !== BORROWER_CIS8_PROOF_SCHEME) {
    throw new ConcordiumError('CIS8_PROOF_SCHEME_REJECTED', 'borrower message: scheme mismatch');
  }
  if (proofScheme.next !== view.length) {
    throw new ConcordiumError('VALEN_BINDING_INPUT_INVALID', 'borrower message has trailing bytes');
  }
  return {
    byteLength: view.length,
    accountHex,
    accountBase58,
    contractIndex,
    contractSubindex,
    genesisHashHex,
    namespace: namespace.text,
    namespaceRepeat: namespaceRepeat.text,
    keyType: keyType.text,
    publicKeyHex,
    proofScheme: proofScheme.text,
  };
}

/**
 * EIP-191 digest of borrower canonical bytes via the existing
 * implementation. Length- and field-validated first: anything that is
 * not exactly this borrower's 255-byte message rejects before hashing.
 */
export function borrowerMessageDigest(canonicalHex: string): `0x${string}` {
  parseBorrowerCanonicalMessage(canonicalHex);
  return ethereumPersonalSignDigest(canonicalHex);
}

/**
 * INDEPENDENT digest implementation over the same bytes using viem's
 * hashMessage. The offline test suite proves this agrees byte-for-byte
 * with borrowerMessageDigest; the two share no code path below viem's
 * keccak.
 */
export function borrowerMessageDigestViem(canonicalHex: string): `0x${string}` {
  const clean = canonicalHex.startsWith('0x') || canonicalHex.startsWith('0X') ? canonicalHex.slice(2) : canonicalHex;
  if (!/^[0-9a-fA-F]*$/.test(clean) || clean.length % 2 !== 0) {
    throw new ConcordiumError('VALEN_BINDING_INPUT_INVALID', 'borrower message: not even-length hex');
  }
  return hashMessage({ raw: new Uint8Array(Buffer.from(clean, 'hex')) });
}

/**
 * Validate a 65-byte personal-sign signature: 0x + 130 hex chars with a
 * recovery value of 27 or 28 (the form the deployed CIS-8 flow verified
 * for Valen; 0/1 y-parity forms are rejected rather than reinterpreted).
 * Returns the normalized lowercase encoding.
 */
export function validateBindingSignature(signatureHex: string): `0x${string}` {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signatureHex)) {
    throw new ConcordiumError('VALEN_BINDING_INPUT_INVALID', 'borrower signature: expected 0x + 65 bytes hex');
  }
  const v = Number.parseInt(signatureHex.slice(-2), 16);
  if (v !== 27 && v !== 28) {
    throw new ConcordiumError(
      'VALEN_BINDING_INPUT_INVALID',
      `borrower signature: recovery value ${v}, expected 27 or 28`,
    );
  }
  return signatureHex.toLowerCase() as `0x${string}`;
}

export interface BindingParamsInput {
  readonly signatureHex: string;
  readonly account: string;
  readonly key: ExternalKeyId;
}

export interface BindingParams {
  /** Full registerExternalKey parameter encoding (hex, no 0x). */
  readonly paramHex: string;
  readonly byteLength: number;
}

function u32le(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value);
  return buffer;
}

function strEnc(text: string): Buffer {
  const bytes = Buffer.from(text, 'utf8');
  return Buffer.concat([u32le(bytes.length), bytes]);
}

/**
 * Pure registerExternalKey parameter encoding: key id + (scheme,
 * signature) proof + empty metadata vector. No identity pins — callers
 * that bind a specific identity must validate first (the borrower
 * builder below does). Exported so the test suite can prove byte-shape
 * equality against the committed Valen service parameter artifact.
 */
export function encodeRegisterExternalKeyParam(
  key: ExternalKeyId,
  proofScheme: string,
  signatureHex: string,
): string {
  const signature = validateBindingSignature(signatureHex);
  const sigBytes = Buffer.from(signature.slice(2), 'hex');
  return Buffer.concat([
    Buffer.from(encodeExternalKeyId(key), 'hex'),
    strEnc(proofScheme),
    u32le(sigBytes.length),
    sigBytes,
    u32le(0),
  ]).toString('hex');
}

/**
 * Build the exact CIS-8 registerExternalKey parameter for the borrower
 * binding. Every input is validated against the borrower pins first:
 * the Valen service account/key, or anything else, rejects — nothing
 * is ever substituted. Preparation only: returns bytes, submits
 * nothing, invokes nothing.
 */
export function buildRegisterExternalKeyParams(input: BindingParamsInput): BindingParams {
  assertBorrowerAccount(input.account);
  assertBorrowerKeyId(input.key);
  const paramHex = encodeRegisterExternalKeyParam(input.key, BORROWER_CIS8_PROOF_SCHEME, input.signatureHex);
  return { paramHex, byteLength: paramHex.length / 2 };
}

/**
 * Recover the signer of a digest/signature pair and require the expected
 * wallet. Used by tests and (later, separately authorized) submission
 * prep — never called with key material, only public values.
 */
export async function assertSignatureRecoversToWallet(
  digestHex: string,
  signatureHex: string,
  wallet: EvmAddress,
): Promise<EvmAddress> {
  const signature = validateBindingSignature(signatureHex);
  const digest = digestHex.startsWith('0x') ? digestHex : `0x${digestHex}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(digest)) {
    throw new ConcordiumError('VALEN_BINDING_INPUT_INVALID', 'borrower digest: expected 32 bytes hex');
  }
  let recovered: string;
  try {
    recovered = await recoverAddress({ hash: digest as `0x${string}`, signature });
  } catch {
    throw new ConcordiumError('VALEN_BINDING_INPUT_INVALID', 'borrower signature: unrecoverable');
  }
  if (recovered.toLowerCase() !== wallet.toLowerCase()) {
    throw new ConcordiumError(
      'EVM_DERIVATION_MISMATCH',
      `borrower signature recovers to ${recovered.toLowerCase()}, expected ${wallet.toLowerCase()}`,
    );
  }
  return recovered.toLowerCase() as EvmAddress;
}

/** Re-derive the borrower wallet from the pinned key (local corroboration). */
export function borrowerWalletFromKey(): EvmAddress {
  return deriveEvmAddress(BORROWER_PUBLIC_KEY_UNCOMPRESSED);
}
