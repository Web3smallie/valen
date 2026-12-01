/**
 * Hand-written input validation and ABI codec for borrower verification.
 * Mirrors the verifier's standing rule: transports return bytes, this
 * module interprets them. The only crypto primitive used is keccak256
 * (for EIP-55 checksums and address derivation tests elsewhere).
 */
import { keccak256, toBytes } from 'viem';
import { secp256k1 } from '@noble/curves/secp256k1';
import { UNTRUSTED_TEXT_CAP } from './constants.js';

export class BorrowerInputError extends Error {}

/** A chain/card string that must never be trusted or narrated. */
export interface UntrustedText {
  readonly value: string;
  readonly untrusted: true;
}

export function capUntrustedText(value: string): UntrustedText {
  return { value: value.slice(0, UNTRUSTED_TEXT_CAP), untrusted: true as const };
}

function isHex(value: string): boolean {
  return /^[0-9a-fA-F]*$/.test(value);
}

/**
 * Normalize a caller-supplied secp256k1 key to lowercase 04-prefixed
 * 65-byte form. Accepts exactly two shapes: `04` + 128 hex chars, or
 * bare 128 hex chars (X‖Y) to which 04 is added once. Everything else
 * — including 0x-less ambiguity, wrong lengths, and non-hex — rejects.
 * A 0x prefix is stripped first (it carries no meaning).
 */
export function normalizeBorrowerKey(input: string): string {
  const clean = input.startsWith('0x') || input.startsWith('0X') ? input.slice(2) : input;
  if (!isHex(clean)) {
    throw new BorrowerInputError('public key is not hex');
  }
  if (clean.length === 130 && clean.toLowerCase().startsWith('04')) {
    return `04${clean.slice(2).toLowerCase()}`;
  }
  if (clean.length === 128) {
    return `04${clean.toLowerCase()}`;
  }
  throw new BorrowerInputError(
    `public key must be 65-byte 04-prefixed or 64-byte bare form, got ${clean.length / 2} bytes`,
  );
}

/** Reject keys that are not secp256k1 curve points. */
export function assertOnCurve(publicKey04Hex: string): void {
  try {
    secp256k1.ProjectivePoint.fromHex(publicKey04Hex.toLowerCase());
  } catch {
    throw new BorrowerInputError('public key is not a secp256k1 curve point');
  }
}

/** EIP-55 checksum re-computed by hand: keccak256 over the ASCII lowercase hex (not the decoded bytes). */
export function eip55Checksum(lowercaseHex: string): string {
  const hash = keccak256(toBytes(lowercaseHex)).slice(2);
  let out = '';
  for (let i = 0; i < lowercaseHex.length; i += 1) {
    const nibble = parseInt(hash[i] as string, 16);
    const ch = lowercaseHex[i] as string;
    out += nibble >= 8 ? ch.toUpperCase() : ch;
  }
  return out;
}

/**
 * Validate an EVM wallet address. Must be 0x + 40 hex chars. All-lower
 * or all-upper forms carry no checksum information and pass as-is;
 * mixed-case input MUST carry a valid EIP-55 checksum. Returns lowercase.
 */
export function normalizeWallet(input: string): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(input)) {
    throw new BorrowerInputError('wallet must be 0x + 40 hex chars');
  }
  const body = input.slice(2);
  const hasLower = /[a-f]/.test(body);
  const hasUpper = /[A-F]/.test(body);
  if (hasLower && hasUpper && eip55Checksum(body.toLowerCase()) !== body) {
    throw new BorrowerInputError('wallet EIP-55 checksum mismatch');
  }
  return `0x${body.toLowerCase()}`;
}

function pad32(hexWithoutPrefix: string): string {
  return hexWithoutPrefix.toLowerCase().padStart(64, '0');
}

/** calldata for fn(address). */
export function encodeAddressCall(selector: string, address: string): string {
  return `${selector}${pad32(address.slice(2))}`;
}

/** calldata for fn(uint256,address). */
export function encodeUintAddressCall(selector: string, value: bigint, address: string): string {
  return `${selector}${pad32(value.toString(16))}${pad32(address.slice(2))}`;
}

function wordToBigInt(returnHex: string, what: string): bigint {
  const clean = returnHex.startsWith('0x') ? returnHex.slice(2) : returnHex;
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) {
    throw new BorrowerInputError(`${what}: expected one 32-byte word, got ${returnHex.slice(0, 20)}...`);
  }
  return BigInt(`0x${clean}`);
}

/** Decode a uint256 return word. */
export function decodeUint256(returnHex: string): bigint {
  return wordToBigInt(returnHex, 'uint256');
}

/** Decode a bool return word (0x00..00 or 0x00..01, nothing else). */
export function decodeBool(returnHex: string): boolean {
  const value = wordToBigInt(returnHex, 'bool');
  if (value !== 0n && value !== 1n) {
    throw new BorrowerInputError('bool word is neither 0 nor 1');
  }
  return value === 1n;
}

export interface RecipientsRecord {
  readonly approved: boolean;
  readonly categoryHex: string;
  readonly label: string;
}

/**
 * Decode recipients(address) -> (bool approved, bytes32 categoryId,
 * string label). Dynamic string via its offset/length prefix; malformed
 * layouts reject instead of misreading.
 */
export function decodeRecipients(returnHex: string): RecipientsRecord {
  const clean = (returnHex.startsWith('0x') ? returnHex.slice(2) : returnHex).toLowerCase();
  if (!isHex(clean) || clean.length < 192 || clean.length % 64 !== 0) {
    throw new BorrowerInputError('recipients: malformed return data');
  }
  const words: string[] = [];
  for (let i = 0; i < clean.length; i += 64) {
    words.push(clean.slice(i, i + 64));
  }
  const approvedWord = BigInt(`0x${words[0] as string}`);
  if (approvedWord !== 0n && approvedWord !== 1n) {
    throw new BorrowerInputError('recipients: approved flag is neither 0 nor 1');
  }
  const categoryHex = `0x${words[1] as string}`;
  const totalBytes = clean.length / 2;
  const offset = Number(BigInt(`0x${words[2] as string}`));
  if (!Number.isInteger(offset) || offset < 0 || offset % 32 !== 0 || offset + 32 > totalBytes) {
    throw new BorrowerInputError('recipients: string offset out of range');
  }
  const length = Number(BigInt(`0x${words[offset / 32] as string}`));
  const start = offset + 32;
  if (start + length > totalBytes) {
    throw new BorrowerInputError('recipients: string length out of range');
  }
  const labelBytes = Buffer.from(clean.slice(start * 2, (start + length) * 2), 'hex');
  return {
    approved: approvedWord === 1n,
    categoryHex,
    label: labelBytes.toString('utf8'),
  };
}
