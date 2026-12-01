/**
 * V3/V4 LoanRegistry detection by dispatcher analysis + hash allowlist.
 *
 * PURPOSE: decide, at MCP startup, which ABI version the deployed
 * LoanRegistry implementation speaks — without trusting a substring
 * search and without ever misclassifying ambiguous bytecode.
 *
 * LAYERS (all must agree; any failure refuses startup):
 *  1. Manifest cross-check: live implementation address must equal the
 *     manifest record (catches unrecorded upgrades).
 *  2. Hash allowlist: keccak256 of the implementation bytecode must equal
 *     a pinned hash. This runs BEFORE dispatcher analysis, so adversarial
 *     bytes can never reach classification: any modification breaks the pin.
 *  3. Dispatcher proof: the pinned version's requestLoan selector must be
 *     a PUSH4->EQ comparison reachable from the runtime entry path, and
 *     the other version's selector bytes must appear NOWHERE in the code
 *     (executable or metadata). Reachability is established by recursive
 *     traversal from offset 0 following constant jumps only; dynamic or
 *     unknown jumps prune that path (pruning can only remove leaves, so
 *     incompleteness fails closed toward "not dispatched").
 *
 * HASH PROVENANCE (reproduce before trusting):
 *  V3: live implementation 0xd47496361e5c485611718bd06065971691d2ba07:
 *    cast code 0xd47496361e5c485611718bd06065971691d2ba07 --block finalized \
 *      --rpc-url https://rpc.testnet.arc.io | xargs cast keccak
 *    == 0x3a8060d2382b69dd871ac94d3efb11b3aee889ef6455b73174645aa3edc3507e
 *    (24184 bytes; also pinned in verifier/pins/arc-testnet.json)
 *  V4: reproducible source build (no deployment):
 *    forge build   # forge 1.8.1, solc 0.8.36 auto-resolved from
 *                  # `pragma solidity ^0.8.24`, optimizer off per
 *                  # foundry.toml defaults; out/ + cache redirected
 *    keccak256(out/LoanRegistry.sol/LoanRegistry.json deployedBytecode)
 *    == 0xb10d2c5850e025be2672c405fd98678d91300167a35d68fc637dacdf72a001cd
 *    (24619 bytes)
 *  NOTE: the pragma floats (^0.8.24); a future solc changes V4 bytes and
 *  therefore fails the pin until re-audited. Pinning solc in foundry.toml
 *  is recommended as a follow-up (out of scope for this module).
 *
 * SELECTOR PROVENANCE: 0xb5fd236d (V3, 15-field proposal) and 0x1e0af345
 * (V4, 16-field +directDisbursement) computed from the committed backend
 * ABIs. Verified live: V3 code dispatches exactly one EQ leaf for V3 and
 * contains zero V4 bytes anywhere (code or metadata); symmetrically V4.
 */
import { keccak256 } from 'viem';
import type { AbiVersion } from '../config/manifest.js';

export const V3_REQUEST_LOAN_SELECTOR = 'b5fd236d';
export const V4_REQUEST_LOAN_SELECTOR = '1e0af345';

export const V3_RUNTIME_HASH =
  '0x3a8060d2382b69dd871ac94d3efb11b3aee889ef6455b73174645aa3edc3507e' as const;
export const V4_RUNTIME_HASH =
  '0xb10d2c5850e025be2672c405fd98678d91300167a35d68fc637dacdf72a001cd' as const;

/** Dispatcher entry preamble all our solc builds share (PUSH1 80 PUSH1 40 MSTORE). */
const DISPATCHER_PREAMBLE = Buffer.from([0x60, 0x80, 0x60, 0x40, 0x52]);

/** Trailer anchor our solc builds emit: CBOR length 0x33, total tail 53 bytes. */
const KNOWN_METADATA_ANCHOR = Buffer.from([0x00, 0x33]);

export type DetectionFailureReason =
  | 'EMPTY_BYTECODE'
  | 'AMBIGUOUS_METADATA'
  | 'UNKNOWN_LAYOUT'
  | 'BOTH_DISPATCHED'
  | 'UNEXPECTED_SELECTOR_BYTES'
  | 'SELECTOR_NOT_DISPATCHED'
  | 'UNKNOWN_CODE_HASH'
  | 'MANIFEST_MISMATCH';

export class AbiDetectionError extends Error {
  readonly reason: DetectionFailureReason;
  constructor(reason: DetectionFailureReason, detail: string) {
    super(`${reason}: ${detail}`);
    this.name = 'AbiDetectionError';
    this.reason = reason;
  }
}

export interface DetectionResult {
  readonly version: AbiVersion;
  readonly implementation: string;
  readonly codeHash: string;
  /** Count of reachable EQ-leaf selectors (diagnostic, not identity). */
  readonly reachableLeaves: number;
}

function hexToBytes(hex: string): Buffer {
  const clean = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  if (!/^[0-9a-fA-F]*$/.test(clean) || clean.length % 2 !== 0) {
    throw new AbiDetectionError('EMPTY_BYTECODE', 'implementation code is not even-length hex');
  }
  return Buffer.from(clean, 'hex');
}

/**
 * Structural check for a candidate solc CBOR metadata tail: a CBOR map
 * whose `solc` entry (0x43 + 3 version bytes) ends exactly where the
 * 2-byte length suffix begins.
 */
function isValidMetadataTail(tail: Buffer): boolean {
  const solcAt = tail.indexOf(Buffer.from('solc', 'utf8'));
  return tail[0] === 0xa2 && solcAt > 0 && tail[solcAt + 4] === 0x43 && tail.length === solcAt + 10;
}

/**
 * Split trailing solc CBOR metadata from executable code. The trailer
 * length is parsed from the blob's own 2-byte length suffix (total tail
 * = suffix + 2); a tail that validates is stripped. A blob ending in our
 * toolchain's known anchor whose tail fails validation is AMBIGUOUS and
 * refuses (corrupt or tampered trailer); anything else proceeds on the
 * full blob as trailer-less code.
 */
function stripMetadataTail(code: Buffer): Buffer {
  if (code.length >= 12) {
    const total = code.readUInt16BE(code.length - 2) + 2;
    if (total >= 12 && total <= 512 && total < code.length) {
      const tail = code.subarray(code.length - total);
      if (isValidMetadataTail(tail)) {
        return code.subarray(0, code.length - total);
      }
    }
    if (code.subarray(code.length - 2).equals(KNOWN_METADATA_ANCHOR)) {
      throw new AbiDetectionError(
        'AMBIGUOUS_METADATA',
        'trailing bytes carry the solc metadata anchor but fail structural validation',
      );
    }
  }
  return code;
}

interface DecodedOp {
  readonly offset: number;
  readonly op: number;
  readonly operand: Buffer | null;
  readonly next: number;
}

function decodeAll(code: Buffer): Map<number, DecodedOp> {
  const insns = new Map<number, DecodedOp>();
  let offset = 0;
  while (offset < code.length) {
    const op = code[offset] as number;
    if (op >= 0x60 && op <= 0x7f) {
      const size = op - 0x5f;
      if (offset + 1 + size > code.length) {
        break;
      }
      insns.set(offset, { offset, op, operand: code.subarray(offset + 1, offset + 1 + size), next: offset + 1 + size });
      offset += 1 + size;
    } else {
      insns.set(offset, { offset, op, operand: null, next: offset + 1 });
      offset += 1;
    }
  }
  return insns;
}

/**
 * Collect PUSH4 constants that feed an EQ comparison reachable from the
 * runtime entry path. Traversal follows fall-through plus constant-dest
 * JUMP/JUMPI only; dynamic or unknown jumps prune that path (sound for
 * inclusion: every collected leaf is genuinely reachable; pruning can
 * only remove leaves, which fails closed toward "not dispatched").
 */
function reachableEqLeaves(executable: Buffer): Set<string> {
  const insns = decodeAll(executable);
  if (!executable.subarray(0, DISPATCHER_PREAMBLE.length).equals(DISPATCHER_PREAMBLE)) {
    throw new AbiDetectionError('UNKNOWN_LAYOUT', 'missing solc dispatcher entry preamble');
  }
  const jumpdests = new Set<number>();
  for (const [offset, insn] of insns) {
    if (insn.op === 0x5b) {
      jumpdests.add(offset);
    }
  }
  // Reverse edges for resolving jump predecessors.
  const predecessors = new Map<number, number[]>();
  for (const [offset, insn] of insns) {
    const list = predecessors.get(insn.next) ?? [];
    list.push(offset);
    predecessors.set(insn.next, list);
  }
  const reached = new Set<number>();
  const stack: number[] = [0];
  while (stack.length > 0) {
    const pc = stack.pop() as number;
    const insn = insns.get(pc);
    if (insn === undefined || reached.has(pc)) {
      continue;
    }
    reached.add(pc);
    if (insn.op === 0x56 || insn.op === 0x57) {
      const preds = predecessors.get(pc) ?? [];
      if (preds.length === 1) {
        const prev = insns.get(preds[0] as number);
        if (
          prev !== undefined &&
          prev.op >= 0x60 &&
          prev.op <= 0x7f &&
          prev.operand !== null &&
          jumpdests.has(Number(BigInt(`0x${prev.operand.toString('hex') || '0'}`)))
        ) {
          stack.push(Number(BigInt(`0x${prev.operand.toString('hex') || '0'}`)));
        }
        // else: dynamic/unknown jump destination — prune this path.
      }
      // else: ambiguous predecessor — prune this path.
      if (insn.op === 0x57 && insns.has(insn.next)) {
        stack.push(insn.next);
      }
    } else if (insn.op === 0x00 || insn.op === 0xf3 || insn.op === 0xfd || insn.op === 0xfe) {
      continue; // terminal opcode
    } else if (insns.has(insn.next)) {
      stack.push(insn.next);
    }
  }
  const leaves = new Set<string>();
  for (const pc of reached) {
    const insn = insns.get(pc);
    if (insn === undefined || insn.op !== 0x63 || insn.operand === null) {
      continue;
    }
    const next = insns.get(insn.next);
    if (next !== undefined && next.op === 0x14) {
      leaves.add(insn.operand.toString('hex'));
    }
  }
  return leaves;
}

function containsBytes(haystack: Buffer, needleHex: string): boolean {
  return haystack.indexOf(Buffer.from(needleHex, 'hex')) !== -1;
}

/**
 * Classify implementation bytecode. Pure: no network, no config.
 * Fail-closed on every ambiguous input — see DetectionFailureReason.
 */
export function classifyBytecode(codeHex: string): { version: Exclude<AbiVersion, never>; reachableLeaves: number } {
  const code = hexToBytes(codeHex);
  if (code.length === 0) {
    throw new AbiDetectionError('EMPTY_BYTECODE', 'no implementation bytecode to inspect');
  }
  const executable = stripMetadataTail(code);
  const leaves = reachableEqLeaves(executable);
  const v3dispatched = leaves.has(V3_REQUEST_LOAN_SELECTOR);
  const v4dispatched = leaves.has(V4_REQUEST_LOAN_SELECTOR);
  // Negative claim uses whole-blob absence (code AND metadata): a watched
  // selector's bytes must not occur anywhere unless dispatched. Both genuine
  // builds satisfy this; decoys and injections refuse here.
  const v3bytes = containsBytes(code, V3_REQUEST_LOAN_SELECTOR);
  const v4bytes = containsBytes(code, V4_REQUEST_LOAN_SELECTOR);
  if (v3dispatched && v4dispatched) {
    throw new AbiDetectionError('BOTH_DISPATCHED', 'both requestLoan selectors are dispatched; refusing to choose');
  }
  if (v3dispatched && !v4bytes) {
    return { version: 'V3', reachableLeaves: leaves.size };
  }
  if (v4dispatched && !v3bytes) {
    return { version: 'V4', reachableLeaves: leaves.size };
  }
  if (v3bytes || v4bytes) {
    throw new AbiDetectionError(
      'UNEXPECTED_SELECTOR_BYTES',
      'requestLoan selector bytes present without a matching dispatch (decoy, data, or metadata contamination)',
    );
  }
  throw new AbiDetectionError('SELECTOR_NOT_DISPATCHED', 'neither requestLoan selector is dispatched');
}

export interface DetectionInput {
  /** Live implementation bytecode (0x hex). */
  readonly codeHex: string;
  /** Implementation address read from the proxy slot. */
  readonly liveImplementation: string;
  /** Expected implementation address from the deployment manifest. */
  readonly manifestImplementation: string;
  /** ABI version the deployment manifest declares. */
  readonly manifestVersion: AbiVersion;
}

/**
 * Full startup decision: manifest cross-check, hash allowlist, then
 * dispatcher proof. Every mismatch refuses with a named reason.
 */
export function detectAbi(input: DetectionInput): DetectionResult {
  if (input.liveImplementation.toLowerCase() !== input.manifestImplementation.toLowerCase()) {
    throw new AbiDetectionError(
      'MANIFEST_MISMATCH',
      `proxy points at ${input.liveImplementation}, manifest records ${input.manifestImplementation}`,
    );
  }
  const codeHash = keccak256(input.codeHex.startsWith('0x') ? (input.codeHex as `0x${string}`) : `0x${input.codeHex}`);
  const pinned =
    codeHash.toLowerCase() === V3_RUNTIME_HASH.toLowerCase()
      ? ('V3' as const)
      : codeHash.toLowerCase() === V4_RUNTIME_HASH.toLowerCase()
        ? ('V4' as const)
        : null;
  if (pinned === null) {
    throw new AbiDetectionError('UNKNOWN_CODE_HASH', `implementation bytecode hash ${codeHash} is not pinned`);
  }
  const { version, reachableLeaves } = classifyBytecode(input.codeHex);
  if (version !== pinned) {
    throw new AbiDetectionError(
      'UNKNOWN_CODE_HASH',
      `hash pins ${pinned} but dispatcher proves ${version}`,
    );
  }
  if (version !== input.manifestVersion) {
    throw new AbiDetectionError(
      'MANIFEST_MISMATCH',
      `chain proves ${version} but manifest declares ${input.manifestVersion}`,
    );
  }
  return {
    version,
    implementation: input.liveImplementation,
    codeHash: codeHash.toLowerCase(),
    reachableLeaves,
  };
}
