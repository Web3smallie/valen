/**
 * Borrower-agent transaction signer — agent runtime ONLY, never MCP.
 *
 * Loads BORROWER_PRIVATE_KEY from the backend .env (git-ignored, see
 * backend/.gitignore), derives the account, and REFUSES unless the
 * derived address equals the pinned borrower wallet (agent 1). The key
 * never leaves this module: logs, errors, and return values carry
 * addresses and hashes only. The MCP server must never import this
 * module (enforced by borrowerSigner.test.ts).
 *
 * Supported borrower operations submit through submitPrepared(), which
 * only targets protocol contracts (LoanRegistry for requests, USDC for
 * approvals, RevenueRouter for repayments) and confirms receipts.
 */
import "./env.js";
import { createWalletClient, getAddress, http, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { arcTestnet } from "../config/arc.js";
import { USDC_ADDRESS, contracts } from "../config/contracts.js";
import { publicClient } from "../chain/publicClient.js";
import { borrowerQueues, withFreshNonce } from "./nonceCoordinator.js";

/**
 * Pinned borrower EOA (agent 1). Must equal BORROWER_ARC_WALLET in
 * concordium/borrowerBinding.ts — a test enforces parity so this module
 * stays free of the Concordium dependency tree.
 */
export const EXPECTED_BORROWER_WALLET = "0x786d491Fb520F3D9D9c7e62156C879fe52d6921E";

/** Protocol contracts the borrower may submit to: requests, approvals, repayments. */
const ALLOWED_TARGETS = new Set<string>([
  contracts.loanRegistry.toLowerCase(),
  contracts.revenueRouter.toLowerCase(),
  USDC_ADDRESS.toLowerCase(),
]);

export class BorrowerKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BorrowerKeyError";
  }
}

export class BorrowerSubmissionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BorrowerSubmissionError";
  }
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_RE = /^0x(?:[0-9a-fA-F]{2})*$/;
const UINT_RE = /^\d+$/;

/**
 * Derive and verify the borrower account from key material. Pure apart
 * from derivation: fully testable with ephemeral keys. Never includes
 * key material in errors — only the derived (wrong) address on mismatch.
 */
export function resolveBorrowerAccount(privateKey: string, expected: string = EXPECTED_BORROWER_WALLET) {
  const trimmed = privateKey.trim();
  let account;
  try {
    account = privateKeyToAccount(trimmed as `0x${string}`);
  } catch {
    throw new BorrowerKeyError("BORROWER_PRIVATE_KEY is malformed (expected 0x-prefixed 32-byte hex).");
  }
  let derived: string;
  let wanted: string;
  try {
    derived = getAddress(account.address);
    wanted = getAddress(expected);
  } catch {
    throw new BorrowerKeyError("Borrower address pin is malformed; refusing to sign.");
  }
  if (derived !== wanted) {
    throw new BorrowerKeyError(
      `Borrower key derives ${derived}, expected ${wanted}; refusing to use the wrong identity.`
    );
  }
  return account;
}

/** Load the borrower account from the agent runtime environment. */
export function loadBorrowerAccount() {
  const key = process.env.BORROWER_PRIVATE_KEY;
  if (!key || key.trim() === "") {
    throw new BorrowerKeyError(
      "BORROWER_PRIVATE_KEY is not set. Add it to backend/.env " +
        "(git-ignored) following docs/agent/runbook.md key-transfer steps."
    );
  }
  return resolveBorrowerAccount(key);
}

/**
 * Personal-sign raw bytes (EIP-191 envelope) as the borrower Arc key.
 * Offline: used for CIS-8 binding proofs, never a transaction.
 * Returns a 0x-prefixed 65-byte signature (v = 27/28).
 */
export async function personalSignRaw(
  account: ReturnType<typeof loadBorrowerAccount>,
  messageHex: string
): Promise<`0x${string}`> {
  const clean = messageHex.startsWith("0x") || messageHex.startsWith("0X") ? messageHex.slice(2) : messageHex;
  if (!/^[0-9a-fA-F]*$/.test(clean) || clean.length % 2 !== 0 || clean.length === 0) {
    throw new BorrowerSubmissionError("Cannot sign: message must be non-empty even-length hex.");
  }
  return account.signMessage({ message: { raw: `0x${clean}` as `0x${string}` } });
}

export async function signBorrowerArcMessage(messageHex: string): Promise<`0x${string}`> {
  return personalSignRaw(loadBorrowerAccount(), messageHex);
}

/** Wallet client bound to the verified borrower account. */
export function getBorrowerWalletClient() {
  const account = loadBorrowerAccount();
  return createWalletClient({
    account,
    chain: arcTestnet,
    transport: http(process.env.ARC_TESTNET_RPC_URL),
  });
}

export interface PreparedSubmission {
  to: string;
  calldata: string;
  value?: string;
}

export interface ValidatedSubmission {
  to: Address;
  data: Hex;
  value: bigint;
}

/** Validate a prepared payload (e.g. valen_prepare_loan output) before signing. Pure. */
export function validatePrepared(submission: PreparedSubmission): ValidatedSubmission {
  if (!ADDRESS_RE.test(submission.to)) {
    throw new BorrowerSubmissionError("Prepared submission has a malformed 'to' address.");
  }
  if (!ALLOWED_TARGETS.has(submission.to.toLowerCase())) {
    throw new BorrowerSubmissionError(
      `Refusing to submit to ${submission.to}: outside the borrower protocol allowlist.`
    );
  }
  if (!HEX_RE.test(submission.calldata)) {
    throw new BorrowerSubmissionError("Prepared submission has malformed calldata.");
  }
  const value = submission.value ?? "0";
  if (!UINT_RE.test(value)) {
    throw new BorrowerSubmissionError("Prepared submission has a malformed 'value'.");
  }
  return { to: submission.to as Address, data: submission.calldata as Hex, value: BigInt(value) };
}

/**
 * Sign and submit a validated prepared payload. Serialized per wallet
 * with a fresh pending nonce read inside the lock, so concurrent
 * submissions never share a nonce. Returns the transaction hash.
 */
export async function submitPrepared(submission: PreparedSubmission): Promise<`0x${string}`> {
  const valid = validatePrepared(submission);
  const wallet = getBorrowerWalletClient();
  const address = wallet.account.address;
  return withFreshNonce(
    `arc:${address.toLowerCase()}`,
    borrowerQueues,
    () => publicClient.getTransactionCount({ address, blockTag: "pending" }),
    (nonce) =>
      wallet.sendTransaction({
        account: wallet.account,
        chain: arcTestnet,
        to: valid.to,
        data: valid.data,
        value: valid.value,
        nonce,
      })
  );
}

export interface Confirmation {
  hash: string;
  status: string;
  blockNumber: string;
}

/** Wait for inclusion and report status. Never exposes key material. */
export async function confirmTransaction(hash: `0x${string}`): Promise<Confirmation> {
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  return {
    hash,
    status: receipt.status,
    blockNumber: receipt.blockNumber.toString(),
  };
}
