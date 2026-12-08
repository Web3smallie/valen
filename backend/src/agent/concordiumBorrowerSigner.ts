/**
 * Borrower-agent Concordium signer — agent runtime ONLY, never MCP.
 *
 * Loads BORROWING_AGENT_CONCORDIUM_PRIVATE_KEY from the backend .env
 * (git-ignored), builds an SDK account signer, verifies control against
 * live on-chain credential keys, and submits borrower transactions
 * (self-transfers for testing; contract updates allowlisted to the
 * pinned CIS-8 / CIS-8004 registries). The key never leaves this
 * module: logs, errors, and return values carry the account address,
 * credential counts, hashes, and the derived PUBLIC verify key only.
 */
import "./env.js";
import { createPrivateKey, createPublicKey } from "node:crypto";
import { ChannelCredentials } from "@grpc/grpc-js";
import { GrpcTransport } from "@protobuf-ts/grpc-transport";
import {
  AccountAddress,
  CcdAmount,
  ConcordiumGRPCClient,
  ContractAddress,
  Energy,
  Parameter,
  ReceiveName,
  SequenceNumber,
  Transaction,
  TransactionExpiry,
  TransactionHash,
  buildBasicAccountSigner,
  getTransactionRejectReason,
  isRejectTransaction,
  isSuccessTransaction,
  signMessage,
  verifyMessageSignature,
  type AccountInfo,
} from "@concordium/web-sdk";
import { CONCORDIUM_TESTNET_POLICY } from "../concordium/config.js";
import { borrowerQueues, withFreshNonce } from "./nonceCoordinator.js";

/** Pinned borrower Concordium account; must equal borrowerBinding's pin (test-enforced). */
export const BORROWER_CONCORDIUM_ACCOUNT = "4Umdpy5fZUi3JQr21GUS4tap1AThci6z9n6gbsRYrtxzE8q1Ls";

/** Fixed verification message. Account binding comes from the signer protocol itself. */
export const KEY_VERIFY_MESSAGE = "Valen borrower Concordium key verification v1";

type AccountKeysView = Pick<AccountInfo, "accountThreshold" | "accountCredentials" | "accountAddress">;

export class ConcordiumKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConcordiumKeyError";
  }
}

const KEY_RE = /^[0-9a-fA-F]{64}$/;

/** Load the borrower Concordium signing key (64 hex chars, no prefix). Never logs it. */
export function loadBorrowerConcordiumKey(): string {
  const raw = process.env.BORROWING_AGENT_CONCORDIUM_PRIVATE_KEY;
  const key = (raw ?? "").trim();
  if (key === "") {
    throw new ConcordiumKeyError(
      "BORROWING_AGENT_CONCORDIUM_PRIVATE_KEY is not set. " +
        "Add it to backend/.env (git-ignored)."
    );
  }
  if (!KEY_RE.test(key)) {
    throw new ConcordiumKeyError(
      "BORROWING_AGENT_CONCORDIUM_PRIVATE_KEY is malformed (expected 64 hex chars)."
    );
  }
  return key.toLowerCase();
}

// PKCS#8 DER prefix wrapping a 32-byte Ed25519 seed (RFC 8410).
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

/**
 * Derive the Ed25519 public verify key (64 hex chars) from a seed.
 * Pure node:crypto, no network. Output is public and safe to display.
 */
export function deriveVerifyKeyHex(privateKeyHex: string): string {
  let spki: Buffer;
  try {
    const seed = Buffer.from(privateKeyHex.trim().toLowerCase(), "hex");
    if (seed.length !== 32) {
      throw new Error("bad length");
    }
    const privateKey = createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
      format: "der",
      type: "pkcs8",
    });
    spki = createPublicKey(privateKey).export({ format: "der", type: "spki" }) as Buffer;
  } catch {
    throw new ConcordiumKeyError("Cannot derive a verify key from the supplied key material.");
  }
  return spki.subarray(-32).toString("hex");
}

/** Build an SDK account signer for the loaded borrower key. */
export function buildBorrowerSigner() {
  return buildBasicAccountSigner(loadBorrowerConcordiumKey());
}

/** Offline sign a message as the borrower Concordium account. No broadcast. */
export async function signBorrowerMessage(message: string | Uint8Array) {
  const signer = buildBorrowerSigner();
  return signMessage(AccountAddress.fromBase58(BORROWER_CONCORDIUM_ACCOUNT), message, signer);
}

/**
 * Prove the loaded key controls the pinned account: sign the fixed
 * verification message and check it against live on-chain credential
 * keys. Returns true only on a cryptographic match.
 */
export async function verifyKeyControlsAccount(accountInfo: AccountKeysView): Promise<boolean> {
  const signer = buildBorrowerSigner();
  const account = AccountAddress.fromBase58(BORROWER_CONCORDIUM_ACCOUNT);
  const signature = await signMessage(account, KEY_VERIFY_MESSAGE, signer);
  return verifyMessageSignature(KEY_VERIFY_MESSAGE, signature, accountInfo);
}

/** Agent-local GRPC client. The shared read-only node module is untouched. */
export function getBorrowerGrpcClient(): ConcordiumGRPCClient {
  const transport = new GrpcTransport({
    host: `${CONCORDIUM_TESTNET_POLICY.grpcHost}:${CONCORDIUM_TESTNET_POLICY.grpcPort}`,
    channelCredentials: ChannelCredentials.createSsl(),
  });
  return new ConcordiumGRPCClient(transport);
}

/** Next nonce for the borrower account (read-only). */
export async function getBorrowerNonce(client: ConcordiumGRPCClient): Promise<SequenceNumber.Type> {
  const info = await client.getAccountInfo(AccountAddress.fromBase58(BORROWER_CONCORDIUM_ACCOUNT));
  return info.accountNonce;
}

/** Harmless self-transfer amount: 1 microCCD to self. Fixed, never parameterized. */
export const SELF_TRANSFER_MICROCCD = 1n;

/** Build (not send) the self-transfer liveness transaction. Offline-safe. */
export function buildSelfTransfer(nonce: SequenceNumber.Type) {
  const account = AccountAddress.fromBase58(BORROWER_CONCORDIUM_ACCOUNT);
  return Transaction.transfer({
    toAddress: account,
    amount: CcdAmount.fromMicroCcd(SELF_TRANSFER_MICROCCD),
  })
    .addMetadata({
      sender: account,
      nonce,
      expiry: TransactionExpiry.futureMinutes(10),
    })
    .build();
}

export interface ContractUpdate {
  contractIndex: bigint;
  contractSubindex: bigint;
  receiveName: string;
  messageHex: string;
  maxEnergy?: number;
}

/** Pinned registry instances are the only allowed update targets. */
function isPinnedRegistry(contractIndex: bigint, contractSubindex: bigint): boolean {
  const p = CONCORDIUM_TESTNET_POLICY;
  return (
    (contractIndex === p.cis8ContractIndex && contractSubindex === p.cis8ContractSubindex) ||
    (contractIndex === p.cis8004ContractIndex && contractSubindex === p.cis8004ContractSubindex)
  );
}

const HEX_RE = /^(0x)?[0-9a-fA-F]*$/;

/** Build (not send) a contract update to a pinned registry. Amount fixed at 0 CCD. Offline-safe. */
export function buildUpdate(input: ContractUpdate, nonce: SequenceNumber.Type) {
  if (!isPinnedRegistry(input.contractIndex, input.contractSubindex)) {
    throw new ConcordiumKeyError(
      `Refusing update to ${input.contractIndex}/${input.contractSubindex}: outside the pinned registries.`
    );
  }
  if (!HEX_RE.test(input.messageHex)) {
    throw new ConcordiumKeyError("Refusing update with malformed message hex.");
  }
  if (!/^[A-Za-z0-9-]+\.[A-Za-z0-9_]+$/.test(input.receiveName)) {
    throw new ConcordiumKeyError("Refusing update with a malformed receiveName.");
  }
  const account = AccountAddress.fromBase58(BORROWER_CONCORDIUM_ACCOUNT);
  return Transaction.updateContract(
    {
      amount: CcdAmount.fromMicroCcd(0n),
      address: ContractAddress.create(input.contractIndex, input.contractSubindex),
      receiveName: ReceiveName.fromStringUnchecked(input.receiveName),
      message: Parameter.fromHexString(input.messageHex.replace(/^0x/, "")),
    },
    Energy.create(input.maxEnergy ?? 30000)
  )
    .addMetadata({
      sender: account,
      nonce,
      expiry: TransactionExpiry.futureMinutes(10),
    })
    .build();
}

export interface SubmissionReceipt {
  hash: string;
  finalized: boolean;
  outcome: string;
  /** True when the poller gave up waiting; resume with checkFinalization — never resubmit. */
  timedOut?: boolean;
}

function summarize(hash: string, finalized: { summary: unknown }): SubmissionReceipt {
  const summary = finalized.summary as Parameters<typeof isSuccessTransaction>[0] | null;
  if (summary === null || summary === undefined) {
    return { hash, finalized: true, outcome: "unknown (node returned no summary)" };
  }
  if (isSuccessTransaction(summary)) {
    return { hash, finalized: true, outcome: "success" };
  }
  if (isRejectTransaction(summary)) {
    return { hash, finalized: true, outcome: `rejected: ${String(getTransactionRejectReason(summary))}` };
  }
  return { hash, finalized: true, outcome: "finalized with unrecognized summary" };
}

/** Minimal status-reader surface: the real GRPC client satisfies this; fakes do too. */
export interface BlockStatusReader {
  getBlockItemStatus(hash: unknown): Promise<{
    status: string;
    outcome?: { summary: unknown };
  }>;
}

export type FinalizationState = "finalized" | "pending" | "unknown";

export interface FinalizationCheck {
  state: FinalizationState;
  receipt?: SubmissionReceipt;
  detail: string;
}

const HASH_RE = /^(0x)?[0-9a-fA-F]{64}$/;

/**
 * Single status read for a KNOWN hash. Read-only: resuming confirmation
 * never rebuilds or resubmits the transaction. Unknown hashes and node
 * errors report `unknown`, never throw, so pollers can ride out blips.
 */
export async function checkFinalization(reader: BlockStatusReader, hashHex: string): Promise<FinalizationCheck> {
  const clean = hashHex.startsWith("0x") ? hashHex.slice(2) : hashHex;
  if (!HASH_RE.test(hashHex)) {
    return { state: "unknown", detail: "malformed transaction hash" };
  }
  let status;
  try {
    status = await reader.getBlockItemStatus(TransactionHash.fromHexString(clean));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { state: "unknown", detail: `status read failed: ${detail.slice(0, 160)}` };
  }
  if (status.status === "finalized" && status.outcome !== undefined) {
    return { state: "finalized", receipt: summarize(clean, status.outcome), detail: "finalized" };
  }
  if (status.status === "finalized") {
    return { state: "unknown", detail: "finalized without an outcome block" };
  }
  if (status.status === "received" || status.status === "committed") {
    return { state: "pending", detail: `status: ${status.status}` };
  }
  return { state: "unknown", detail: `unexpected node status: ${String(status.status).slice(0, 60)}` };
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export interface PollOptions {
  deadlineMs?: number;
  intervalMs?: number;
}

/**
 * Poll one known hash until finalized or the deadline. Delayed
 * finalization simply keeps polling; on timeout the receipt reports
 * `timedOut` with resume instructions — the transaction is NEVER
 * resubmitted (a duplicate send would burn a fresh nonce or collide).
 */
export async function pollFinalization(
  reader: BlockStatusReader,
  hashHex: string,
  options: PollOptions = {}
): Promise<SubmissionReceipt> {
  const deadlineMs = options.deadlineMs ?? 180000;
  const intervalMs = options.intervalMs ?? 4000;
  const started = Date.now();
  let last = "sending";
  for (;;) {
    const check = await checkFinalization(reader, hashHex);
    if (check.state === "finalized" && check.receipt !== undefined) {
      return check.receipt;
    }
    last = check.detail;
    if (Date.now() - started >= deadlineMs) {
      return {
        hash: hashHex.startsWith("0x") ? hashHex.slice(2) : hashHex,
        finalized: false,
        outcome:
          `timeout after ${deadlineMs}ms (last: ${last}); ` +
          `resume with checkFinalization on the same hash — do not resubmit`,
        timedOut: true,
      };
    }
    await sleep(intervalMs);
  }
}

async function sendAndConfirm(
  client: ConcordiumGRPCClient,
  built: Parameters<typeof Transaction.signAndFinalize>[0],
  timeoutMs: number
): Promise<SubmissionReceipt> {
  const signer = buildBorrowerSigner();
  const finalizedTx = await Transaction.signAndFinalize(built, signer);
  const hash = await client.sendTransaction(finalizedTx);
  const hashHex = TransactionHash.toHexString(hash);
  return pollFinalization(client, hashHex, { deadlineMs: timeoutMs });
}

/** Submit the harmless 1-microCCD self-transfer and wait for finalization. */
export async function submitSelfTransfer(
  client: ConcordiumGRPCClient = getBorrowerGrpcClient(),
  timeoutMs = 180000
): Promise<SubmissionReceipt> {
  return withFreshNonce(
    `ccd:${BORROWER_CONCORDIUM_ACCOUNT}`,
    borrowerQueues,
    () => getBorrowerNonce(client),
    (nonce) => sendAndConfirm(client, buildSelfTransfer(nonce), timeoutMs)
  );
}

/** Submit a contract update to a pinned registry and wait for finalization. */
export async function submitUpdate(
  input: ContractUpdate,
  client: ConcordiumGRPCClient = getBorrowerGrpcClient(),
  timeoutMs = 180000
): Promise<SubmissionReceipt> {
  return withFreshNonce(
    `ccd:${BORROWER_CONCORDIUM_ACCOUNT}`,
    borrowerQueues,
    () => getBorrowerNonce(client),
    (nonce) => sendAndConfirm(client, buildUpdate(input, nonce), timeoutMs)
  );
}
