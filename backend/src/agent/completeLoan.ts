/**
 * End-to-end loan lifecycle runner: `npm run loan:complete -- --loan-id 1`
 * (local demo command, run from backend/). Drives ONE existing loan from
 * its current state through funding, milestone release, borrower
 * repayment, and pool reconciliation against the DEPLOYED contracts.
 *
 * Safety shape (read before running):
 * - Read-only preflight first: chain id, loan state/ownership, owner
 *   identity (derived address only — keys are never printed), pool
 *   liquidity and capacity, milestone state, borrower funds, expiry.
 * - Every broadcast is preceded by an eth_call simulation of the exact
 *   payload; a sim revert stops the run before any gas is spent.
 * - Every step re-reads on-chain state immediately before acting, waits
 *   for its receipt, and verifies the expected state change. A step
 *   whose work is already done is SKIPPED, so reruns never duplicate
 *   funding, releases, approvals, repayments, or reconciliation.
 * - Any failure stops the run immediately with the exact step and
 *   reason. Transactions are never blindly retried.
 * - `--dry-run` performs preflight + the funding simulation + the full
 *   step plan and exits without broadcasting anything.
 *
 * Key handling: the owner signs via the existing deployer wallet client
 * (DEPLOYER_PRIVATE_KEY) and the borrower via the existing borrower
 * signer (BORROWER_PRIVATE_KEY). Both come from the local backend/.env
 * only; neither is printed, logged, or embedded in output.
 */
import "./env.js";
import { pathToFileURL } from "node:url";
import {
  encodeFunctionData,
  getAddress,
  parseAbi,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { arcTestnet } from "../config/arc.js";
import { USDC_ADDRESS, contracts } from "../config/contracts.js";
import { publicClient } from "../chain/publicClient.js";
import { getAgentCredit } from "../lib/queries/credit.js";
import { LoanRegistryAbi } from "../abis/LoanRegistry.js";
import { confirmTransaction, submitPrepared } from "./borrowerSigner.js";

// ---------------------------------------------------------------------------
// Constants (deployed Arc Testnet protocol; never edited here)
// ---------------------------------------------------------------------------

const EXPECTED_CHAIN_ID = 5042002;
const EXPECTED_OWNER = "0xB0E8Ba6aFe21371AD4001e611224FC200FD10144";
const EXPECTED_BORROWER = "0x786d491Fb520F3D9D9c7e62156C879fe52d6921E";
const EXPECTED_AGENT_ID = 1n;
const CONFIRM_TIMEOUT_MS = 300000;

const ERC20_ABI = parseAbi([
  "function approve(address spender, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
]);

const VAULT_WRITE_ABI = parseAbi([
  "function fundFromPool(uint256 loanId)",
  "function releaseMilestone(uint256 loanId, uint256 milestoneIndex)",
]);

const ROUTER_WRITE_ABI = parseAbi([
  "function repayLoan(uint256 loanId, uint256 amount)",
  "function totalRecovered(uint256 loanId) view returns (uint256)",
]);

const POOL_LIFECYCLE_ABI = parseAbi([
  "function reconcileLoan(uint256 loanId)",
  "function finalized(uint256 loanId) view returns (bool)",
  "function idleLedger() view returns (uint256)",
  "function activeLoanCount() view returns (uint256)",
  "function maxActiveLoans() view returns (uint256)",
]);

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

export class LifecycleError extends Error {
  constructor(
    readonly step: string,
    message: string
  ) {
    super(`[${step}] ${message}`);
    this.name = "LifecycleError";
  }
}

function log(message: string): void {
  console.log(`[loan:complete] ${message}`);
}

function fmtUsdc(raw: bigint): string {
  const whole = raw / 1000000n;
  const frac = (raw % 1000000n).toString().padStart(6, "0").slice(0, 2);
  return `${whole.toString()}.${frac} USDC`;
}

function shortHash(hash: string): string {
  return `${hash.slice(0, 10)}…${hash.slice(-8)}`;
}

export interface CliArgs {
  readonly loanId: bigint;
  readonly dryRun: boolean;
}

export function parseArgs(argv: readonly string[]): CliArgs {
  let loanId: bigint | null = null;
  let dryRun = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--loan-id") {
      const raw = argv[i + 1];
      if (raw === undefined || !/^\d+$/.test(raw)) {
        throw new LifecycleError("args", "--loan-id needs a non-negative integer value.");
      }
      loanId = BigInt(raw);
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      throw new LifecycleError(
        "args",
        "Usage: npm run loan:complete -- --loan-id <id> [--dry-run]. Drives one loan from funding through reconciliation."
      );
    } else {
      throw new LifecycleError("args", `unknown flag "${arg}". See --help.`);
    }
  }
  if (loanId === null) {
    throw new LifecycleError("args", "--loan-id <id> is required.");
  }
  return { loanId, dryRun };
}

// ---------------------------------------------------------------------------
// Chain snapshot (everything the planner and the report need)
// ---------------------------------------------------------------------------

export interface LoanSnapshot {
  readonly chainId: number;
  readonly status: number;
  readonly agentId: bigint;
  readonly borrower: Address;
  readonly lender: Address;
  readonly principal: bigint;
  readonly due: bigint;
  readonly creditWallet: Address;
  readonly expiresAt: bigint;
  readonly nowSec: bigint;
  readonly registryOwner: Address;
  readonly vaultOwner: Address;
  readonly poolOwner: Address;
  readonly poolVault: Address;
  readonly idle: bigint;
  readonly activeCount: bigint;
  readonly maxActive: bigint;
  readonly milestones: ReadonlyArray<{ amount: bigint; released: boolean }>;
  readonly borrowerBalance: bigint;
  readonly creditWalletBalance: bigint;
  readonly allowance: bigint;
  readonly recovered: bigint;
  readonly finalized: boolean;
  readonly poolBalance: bigint;
}

async function readSnapshot(loanId: bigint): Promise<LoanSnapshot> {
  const nextLoanId = (await publicClient.readContract({
    address: contracts.loanRegistry,
    abi: LoanRegistryAbi,
    functionName: "nextLoanId",
  })) as bigint;
  if (loanId >= nextLoanId) {
    throw new LifecycleError("preflight", `loan ${loanId} does not exist (nextLoanId is ${nextLoanId}).`);
  }
  const loan = (await publicClient.readContract({
    address: contracts.loanRegistry,
    abi: LoanRegistryAbi,
    functionName: "getLoan",
    args: [loanId],
  })) as unknown as {
    status: number;
    agentId: bigint;
    borrower: Address;
    lender: Address;
    principal: bigint;
    totalRepaymentDue: bigint;
    creditWallet: Address;
    expiresAt: bigint;
  };
  const [
    chainId,
    registryOwner,
    vaultOwner,
    poolOwner,
    poolVault,
    idle,
    activeCount,
    maxActive,
    milestones,
    borrowerBalance,
    creditWalletBalance,
    allowance,
    recovered,
    finalized,
    poolBalance,
  ] = await Promise.all([
    publicClient.getChainId(),
    publicClient.readContract({ address: contracts.loanRegistry, abi: LoanRegistryAbi, functionName: "owner" }),
    publicClient.readContract({
      address: contracts.loanVault,
      abi: parseAbi(["function owner() view returns (address)"]),
      functionName: "owner",
    }),
    publicClient.readContract({
      address: contracts.liquidityPool,
      abi: parseAbi(["function owner() view returns (address)"]),
      functionName: "owner",
    }),
    publicClient.readContract({
      address: contracts.liquidityPool,
      abi: parseAbi(["function loanVault() view returns (address)"]),
      functionName: "loanVault",
    }),
    publicClient.readContract({ address: contracts.liquidityPool, abi: POOL_LIFECYCLE_ABI, functionName: "idleLedger" }),
    publicClient.readContract({ address: contracts.liquidityPool, abi: POOL_LIFECYCLE_ABI, functionName: "activeLoanCount" }),
    publicClient.readContract({ address: contracts.liquidityPool, abi: POOL_LIFECYCLE_ABI, functionName: "maxActiveLoans" }),
    publicClient.readContract({
      address: contracts.loanRegistry,
      abi: LoanRegistryAbi,
      functionName: "getMilestones",
      args: [loanId],
    }) as Promise<ReadonlyArray<{ amount: bigint; released: boolean }>>,
    publicClient.readContract({
      address: USDC_ADDRESS,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [loan.borrower],
    }),
    publicClient.readContract({
      address: USDC_ADDRESS,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [loan.creditWallet],
    }),
    publicClient.readContract({
      address: USDC_ADDRESS,
      abi: ERC20_ABI,
      functionName: "allowance",
      args: [loan.borrower, contracts.revenueRouter],
    }),
    publicClient.readContract({
      address: contracts.revenueRouter,
      abi: ROUTER_WRITE_ABI,
      functionName: "totalRecovered",
      args: [loanId],
    }),
    publicClient.readContract({
      address: contracts.liquidityPool,
      abi: POOL_LIFECYCLE_ABI,
      functionName: "finalized",
      args: [loanId],
    }),
    publicClient.readContract({
      address: USDC_ADDRESS,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [contracts.liquidityPool],
    }),
  ]);
  return {
    chainId,
    status: loan.status,
    agentId: loan.agentId,
    borrower: loan.borrower,
    lender: loan.lender,
    principal: loan.principal,
    due: loan.totalRepaymentDue,
    creditWallet: loan.creditWallet,
    expiresAt: loan.expiresAt,
    nowSec: BigInt(Math.floor(Date.now() / 1000)),
    registryOwner: registryOwner as Address,
    vaultOwner: vaultOwner as Address,
    poolOwner: poolOwner as Address,
    poolVault: poolVault as Address,
    idle: idle as bigint,
    activeCount: activeCount as bigint,
    maxActive: maxActive as bigint,
    milestones,
    borrowerBalance: borrowerBalance as bigint,
    creditWalletBalance: creditWalletBalance as bigint,
    allowance: allowance as bigint,
    recovered: recovered as bigint,
    finalized: finalized as boolean,
    poolBalance: poolBalance as bigint,
  };
}

// ---------------------------------------------------------------------------
// Pure lifecycle planner: state in, step decisions out (unit-tested)
// ---------------------------------------------------------------------------

export type StepAction =
  | { readonly mode: "execute" }
  | { readonly mode: "skip"; readonly reason: string };

export interface LifecyclePlan {
  readonly fund: StepAction;
  readonly release: StepAction;
  readonly approve: StepAction;
  readonly repay: StepAction;
  readonly reconcile: StepAction;
  /** Amount the repay step will submit (full due minus already recovered). */
  readonly repayAmount: bigint;
}

/**
 * Decide every step from a fresh snapshot. Terminal or unexpected states
 * throw (abort the run) instead of guessing; completed work skips so
 * reruns never duplicate a transaction. Pure: fully unit-testable.
 */
export function planLifecycle(snap: LoanSnapshot): LifecyclePlan {
  if (snap.chainId !== EXPECTED_CHAIN_ID) {
    throw new LifecycleError("preflight", `wrong chain: got ${snap.chainId}, want ${EXPECTED_CHAIN_ID}.`);
  }
  if (snap.agentId !== EXPECTED_AGENT_ID || snap.borrower.toLowerCase() !== EXPECTED_BORROWER.toLowerCase()) {
    throw new LifecycleError("preflight", "loan does not belong to borrower agent 1; refusing.");
  }
  for (const [name, actual] of [
    ["registry owner", snap.registryOwner],
    ["vault owner", snap.vaultOwner],
    ["pool owner", snap.poolOwner],
  ] as const) {
    if (actual.toLowerCase() !== EXPECTED_OWNER.toLowerCase()) {
      throw new LifecycleError("preflight", `${name} mismatch: got ${actual}.`);
    }
  }
  if (snap.poolVault.toLowerCase() !== contracts.loanVault.toLowerCase()) {
    throw new LifecycleError("preflight", "pool.loanVault wiring mismatch.");
  }
  if (snap.nowSec >= snap.expiresAt) {
    throw new LifecycleError("preflight", "loan already expired; expiry settlement is out of scope for this command.");
  }
  // Status: 0 Requested, 1 PendingApproval, 4 Active, 5 Repaid, 6 Defaulted.
  if (snap.status === 5) {
    const done: StepAction = { mode: "skip", reason: "loan already repaid" };
    return { fund: done, release: done, approve: done, repay: done, reconcile: snap.finalized ? done : { mode: "execute" }, repayAmount: 0n };
  }
  if (snap.status === 1) {
    throw new LifecycleError(
      "preflight",
      "loan is PendingApproval: owner approveLoan is a judgment call outside this command. Approve first, then rerun."
    );
  }
  if (snap.status !== 0 && snap.status !== 4) {
    throw new LifecycleError("preflight", `unexpected loan status ${snap.status}; refusing.`);
  }
  const funded = snap.status === 4;
  const fund: StepAction = funded
    ? { mode: "skip", reason: "loan already Active" }
    : { mode: "execute" };
  if (!funded) {
    if (snap.idle < snap.principal) {
      throw new LifecycleError("preflight", `pool idle ${snap.idle} below principal ${snap.principal}.`);
    }
    if (snap.activeCount >= snap.maxActive) {
      throw new LifecycleError("preflight", "pool at max active loans.");
    }
  }
  const milestone = snap.milestones[0];
  if (milestone === undefined) {
    throw new LifecycleError("preflight", "loan has no milestones; refusing.");
  }
  const release: StepAction = milestone.released
    ? { mode: "skip", reason: "milestone 0 already released" }
    : { mode: "execute" };
  const remaining = snap.due > snap.recovered ? snap.due - snap.recovered : 0n;
  const repay: StepAction =
    remaining === 0n ? { mode: "skip", reason: "repayment already complete" } : { mode: "execute" };
  const approve: StepAction =
    remaining === 0n
      ? { mode: "skip", reason: "repayment already complete" }
      : snap.allowance >= remaining
        ? { mode: "skip", reason: "router allowance already sufficient" }
        : { mode: "execute" };
  if (repay.mode === "execute" && snap.borrowerBalance < remaining) {
    throw new LifecycleError(
      "preflight",
      `borrower balance ${fmtUsdc(snap.borrowerBalance)} below remaining due ${fmtUsdc(remaining)}.`
    );
  }
  const reconcile: StepAction = snap.finalized
    ? { mode: "skip", reason: "pool accounting already finalized for this loan" }
    : { mode: "execute" };
  return { fund, release, approve, repay, reconcile, repayAmount: remaining };
}

// ---------------------------------------------------------------------------
// Key verification (derived addresses only — keys never printed)
// ---------------------------------------------------------------------------

export function verifyOwnerKey(): Address {
  const key = process.env.DEPLOYER_PRIVATE_KEY;
  if (key === undefined || key.trim() === "") {
    throw new LifecycleError("preflight", "DEPLOYER_PRIVATE_KEY is not set in backend/.env.");
  }
  let derived: string;
  try {
    derived = getAddress(privateKeyToAccount(key.trim() as `0x${string}`).address);
  } catch {
    throw new LifecycleError("preflight", "DEPLOYER_PRIVATE_KEY is malformed.");
  }
  if (derived.toLowerCase() !== EXPECTED_OWNER.toLowerCase()) {
    throw new LifecycleError("preflight", `deployer key derives ${derived}, not the protocol owner; refusing.`);
  }
  return derived as Address;
}

export function verifyBorrowerKey(): Address {
  const key = process.env.BORROWER_PRIVATE_KEY;
  if (key === undefined || key.trim() === "") {
    throw new LifecycleError("preflight", "BORROWER_PRIVATE_KEY is not set in backend/.env.");
  }
  let derived: string;
  try {
    derived = getAddress(privateKeyToAccount(key.trim() as `0x${string}`).address);
  } catch {
    throw new LifecycleError("preflight", "BORROWER_PRIVATE_KEY is malformed.");
  }
  if (derived.toLowerCase() !== EXPECTED_BORROWER.toLowerCase()) {
    throw new LifecycleError("preflight", `borrower key derives ${derived}, not agent 1's wallet; refusing.`);
  }
  return derived as Address;
}

// ---------------------------------------------------------------------------
// Transaction execution (simulate, send, confirm, verify)
// ---------------------------------------------------------------------------

export interface StepReceipt {
  readonly hash: `0x${string}`;
  readonly blockNumber: string;
}

async function waitReceipt(hash: `0x${string}`, step: string): Promise<StepReceipt> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new LifecycleError(
            step,
            `confirmation timed out for ${hash}. Status UNKNOWN — check the hash on-chain before rerunning (reruns are state-checked and will skip completed work).`
          )
        ),
      CONFIRM_TIMEOUT_MS
    );
  });
  try {
    const receipt = (await Promise.race([
      publicClient.waitForTransactionReceipt({ hash }),
      timeout,
    ])) as unknown as { status: string; blockNumber: bigint };
    if (receipt.status !== "success") {
      throw new LifecycleError(step, `transaction ${shortHash(hash)} reverted on-chain (status ${receipt.status}).`);
    }
    return { hash, blockNumber: receipt.blockNumber.toString() };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function simulate(step: string, to: Address, data: Hex, from: Address, value = 0n): Promise<void> {
  try {
    await publicClient.call({ to, data, account: from, value });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new LifecycleError(step, `pre-broadcast simulation reverted; nothing sent. ${detail.slice(0, 300)}`);
  }
}

async function sendOwner(step: string, to: Address, data: Hex): Promise<StepReceipt> {
  // Imported lazily so a missing deployer key fails in preflight with a
  // clear message instead of at module load.
  const { walletClient } = await import("../chain/walletClient.js");
  const hash = await walletClient.sendTransaction({ to, data, value: 0n });
  log(`${step}: broadcast ${shortHash(hash)}; awaiting confirmation…`);
  return waitReceipt(hash, step);
}

async function sendBorrower(step: string, to: string, calldata: string): Promise<StepReceipt> {
  const hash = await submitPrepared({ to, calldata, value: "0" });
  log(`${step}: broadcast ${shortHash(hash)}; awaiting confirmation…`);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new LifecycleError(
            step,
            `confirmation timed out for ${hash}. Status UNKNOWN — check the hash on-chain before rerunning (reruns are state-checked and will skip completed work).`
          )
        ),
      CONFIRM_TIMEOUT_MS
    );
  });
  try {
    const confirmed = await Promise.race([confirmTransaction(hash), timeout]);
    if (confirmed.status !== "success") {
      throw new LifecycleError(step, `transaction ${shortHash(hash)} reverted on-chain.`);
    }
    return { hash, blockNumber: confirmed.blockNumber };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

export interface LifecycleReport {
  readonly loanId: string;
  readonly finalStatus: number;
  readonly succeeded: boolean;
  readonly fundTx: string | null;
  readonly releaseTx: string | null;
  readonly approveTx: string | null;
  readonly repayTx: string | null;
  readonly reconcileTx: string | null;
  readonly principal: string;
  readonly due: string;
  readonly borrowerBalanceBefore: string;
  readonly borrowerBalanceAfter: string;
  readonly poolIdleBefore: string;
  readonly poolIdleAfter: string;
  readonly poolBalanceBefore: string;
  readonly poolBalanceAfter: string;
  readonly discrepancy: string;
  readonly credit: string;
  readonly skipped: readonly string[];
}

export function formatReport(report: LifecycleReport): string {
  const lines = [
    `loan ${report.loanId}: ${report.succeeded ? "LIFECYCLE COMPLETE" : "INCOMPLETE"} (status ${report.finalStatus})`,
    `fund tx:        ${report.fundTx ?? "(skipped: already funded)"}`,
    `release tx:     ${report.releaseTx ?? "(skipped: already released)"}`,
    `approve tx:     ${report.approveTx ?? "(skipped: allowance sufficient)"}`,
    `repay tx:       ${report.repayTx ?? "(skipped: repayment complete)"}`,
    `reconcile tx:   ${report.reconcileTx ?? "(skipped: already finalized)"}`,
    `principal:      ${fmtUsdc(BigInt(report.principal))} | due: ${fmtUsdc(BigInt(report.due))}`,
    `borrower USDC:  ${fmtUsdc(BigInt(report.borrowerBalanceBefore))} -> ${fmtUsdc(BigInt(report.borrowerBalanceAfter))}`,
    `pool idle:      ${fmtUsdc(BigInt(report.poolIdleBefore))} -> ${fmtUsdc(BigInt(report.poolIdleAfter))}`,
    `pool balance:   ${fmtUsdc(BigInt(report.poolBalanceBefore))} -> ${fmtUsdc(BigInt(report.poolBalanceAfter))}`,
    `KI-1 note: ledger gain vs physical inflow differs by ${report.discrepancy} (known reserve-skim overstatement; contracts untouched).`,
    `credit record:  ${report.credit}`,
  ];
  if (report.skipped.length > 0) {
    lines.push(`skipped steps:  ${report.skipped.join("; ")}`);
  }
  return lines.map((line) => `[loan:complete] ${line}`).join("\n");
}

// ---------------------------------------------------------------------------
// Main flow
// ---------------------------------------------------------------------------

export interface CompletionProgress {
  fundTx: string | null;
  releaseTx: string | null;
  approveTx: string | null;
  repayTx: string | null;
  reconcileTx: string | null;
  skipped: string[];
}

export function emptyProgress(): CompletionProgress {
  return { fundTx: null, releaseTx: null, approveTx: null, repayTx: null, reconcileTx: null, skipped: [] };
}

export interface CompletionOptions {
  readonly loanId: bigint;
  readonly dryRun: boolean;
  readonly owner: Address;
  readonly borrower: Address;
  /** Caller-owned accumulator: populated as steps land, readable after a throw. */
  readonly progress?: CompletionProgress;
}

/**
 * Run the fund → release → approve → repay → reconcile completion for one
 * loan, sharing the CLI's exact semantics (simulate-then-send, re-read
 * before every step, skip completed work, verify each state change).
 * Throws LifecycleError on the first failure; `options.progress` keeps
 * whatever landed before the throw.
 */
export async function runLoanCompletion(options: CompletionOptions): Promise<LifecycleReport> {
  const { loanId, dryRun, owner, borrower } = options;
  const progress = options.progress ?? emptyProgress();

  const before = await readSnapshot(loanId);
  const plan = planLifecycle(before);
  const skipped: string[] = [];
  for (const [name, action] of Object.entries(plan)) {
    if (name !== "repayAmount" && (action as StepAction).mode === "skip") {
      skipped.push(`${name}: ${(action as StepAction).mode === "skip" ? ((action as { reason: string }).reason ?? "") : ""}`);
    }
  }
  progress.skipped.push(...skipped);
  log(
    `plan for loan ${loanId}: ` +
      (["fund", "release", "approve", "repay", "reconcile"] as const)
        .map((step) => `${step}=${plan[step].mode}`)
        .join(" ")
  );
  if (dryRun) {
    if (plan.fund.mode === "execute") {
      const data = encodeFunctionData({ abi: VAULT_WRITE_ABI, functionName: "fundFromPool", args: [loanId] });
      await simulate("fund", contracts.loanVault, data, owner);
      log("dry-run: fundFromPool simulation passed; nothing broadcast.");
    }
    log("dry-run complete: no transactions broadcast.");
    return {
      loanId: loanId.toString(),
      finalStatus: before.status,
      succeeded: false,
      fundTx: null,
      releaseTx: null,
      approveTx: null,
      repayTx: null,
      reconcileTx: null,
      principal: before.principal.toString(),
      due: before.due.toString(),
      borrowerBalanceBefore: before.borrowerBalance.toString(),
      borrowerBalanceAfter: before.borrowerBalance.toString(),
      poolIdleBefore: before.idle.toString(),
      poolIdleAfter: before.idle.toString(),
      poolBalanceBefore: before.poolBalance.toString(),
      poolBalanceAfter: before.poolBalance.toString(),
      discrepancy: fmtUsdc(0n),
      credit: "not queried (dry-run)",
      skipped,
    };
  }

  let fundTx: string | null = null;
  let releaseTx: string | null = null;
  let approveTx: string | null = null;
  let repayTx: string | null = null;
  let reconcileTx: string | null = null;

  const refresh = async (): Promise<LifecyclePlan> => planLifecycle(await readSnapshot(loanId));

  // 1. Fund (owner).
  if ((await refresh()).fund.mode === "execute") {
    const data = encodeFunctionData({ abi: VAULT_WRITE_ABI, functionName: "fundFromPool", args: [loanId] });
    await simulate("fund", contracts.loanVault, data, owner);
    const receipt = await sendOwner("fund", contracts.loanVault, data);
    fundTx = receipt.hash;
    progress.fundTx = receipt.hash;
    const status = ((await readSnapshot(loanId)).status);
    if (status !== 4) {
      throw new LifecycleError("fund", `funded but status is ${status}, want Active (4). Stopping.`);
    }
    log(`fund confirmed in block ${receipt.blockNumber}; loan Active.`);
  } else {
    log("fund skipped (already Active).");
  }

  // 2. Release milestone 0 (owner attests for the pool).
  if ((await refresh()).release.mode === "execute") {
    const creditBefore = (await readSnapshot(loanId)).creditWalletBalance;
    const data = encodeFunctionData({ abi: VAULT_WRITE_ABI, functionName: "releaseMilestone", args: [loanId, 0n] });
    await simulate("release", contracts.loanVault, data, owner);
    const receipt = await sendOwner("release", contracts.loanVault, data);
    releaseTx = receipt.hash;
    progress.releaseTx = receipt.hash;
    const after = await readSnapshot(loanId);
    const milestone = after.milestones[0];
    if (milestone === undefined || !milestone.released) {
      throw new LifecycleError("release", "milestone 0 not marked released after confirmation. Stopping.");
    }
    const disbursed = after.creditWalletBalance - creditBefore;
    log(`release confirmed in block ${receipt.blockNumber}; disbursed ${fmtUsdc(disbursed)} to the credit wallet.`);
  } else {
    log("release skipped (milestone 0 already released).");
  }

  // 3. Approve router for the exact remaining due (borrower).
  const preApprove = await refresh();
  if (preApprove.approve.mode === "execute") {
    const amount = preApprove.repayAmount;
    const data = encodeFunctionData({ abi: ERC20_ABI, functionName: "approve", args: [contracts.revenueRouter, amount] });
    await simulate("approve", USDC_ADDRESS, data, borrower);
    const receipt = await sendBorrower("approve", USDC_ADDRESS, data);
    approveTx = receipt.hash;
    progress.approveTx = receipt.hash;
    const allowanceAfter = (await readSnapshot(loanId)).allowance;
    if (allowanceAfter < amount) {
      throw new LifecycleError("approve", "allowance still insufficient after confirmation. Stopping.");
    }
    log(`approve confirmed in block ${receipt.blockNumber}; allowance ${fmtUsdc(allowanceAfter)}.`);
  } else {
    log("approve skipped (allowance already sufficient or nothing due).");
  }

  // 4. Repay (borrower).
  if ((await refresh()).repay.mode === "execute") {
    const snap = await readSnapshot(loanId);
    const remaining = snap.due > snap.recovered ? snap.due - snap.recovered : 0n;
    const data = encodeFunctionData({ abi: ROUTER_WRITE_ABI, functionName: "repayLoan", args: [loanId, remaining] });
    await simulate("repay", contracts.revenueRouter, data, borrower);
    const receipt = await sendBorrower("repay", contracts.revenueRouter, data);
    repayTx = receipt.hash;
    progress.repayTx = receipt.hash;
    const status = (await readSnapshot(loanId)).status;
    if (status !== 5) {
      throw new LifecycleError("repay", `repaid but status is ${status}, want Repaid (5). Stopping.`);
    }
    log(`repay confirmed in block ${receipt.blockNumber}; loan Repaid.`);
  } else {
    log("repay skipped (repayment already complete).");
  }

  // 5. Reconcile pool accounting (permissionless; sent from owner account for log clarity).
  if ((await refresh()).reconcile.mode === "execute") {
    const data = encodeFunctionData({ abi: POOL_LIFECYCLE_ABI, functionName: "reconcileLoan", args: [loanId] });
    await simulate("reconcile", contracts.liquidityPool, data, owner);
    const receipt = await sendOwner("reconcile", contracts.liquidityPool, data);
    reconcileTx = receipt.hash;
    progress.reconcileTx = receipt.hash;
    log(`reconcile confirmed in block ${receipt.blockNumber}.`);
  } else {
    log("reconcile skipped (already finalized).");
  }

  const after = await readSnapshot(loanId);
  let credit = "unavailable";
  try {
    const record = await getAgentCredit(EXPECTED_AGENT_ID);
    credit = record.ok ? JSON.stringify(record.data.record ?? record.data).slice(0, 300) : "query failed";
  } catch {
    credit = "query failed";
  }
  const ledgerGain = after.idle - before.idle;
  const physicalGain = after.poolBalance - before.poolBalance;
  const report: LifecycleReport = {
      loanId: loanId.toString(),
      finalStatus: after.status,
      succeeded: after.status === 5,
      fundTx,
      releaseTx,
      approveTx,
      repayTx,
      reconcileTx,
      principal: before.principal.toString(),
      due: before.due.toString(),
      borrowerBalanceBefore: before.borrowerBalance.toString(),
      borrowerBalanceAfter: after.borrowerBalance.toString(),
      poolIdleBefore: before.idle.toString(),
      poolIdleAfter: after.idle.toString(),
      poolBalanceBefore: before.poolBalance.toString(),
      poolBalanceAfter: after.poolBalance.toString(),
      discrepancy: fmtUsdc(ledgerGain > physicalGain ? ledgerGain - physicalGain : physicalGain - ledgerGain),
      credit,
      skipped,
  };
  console.log(formatReport(report));
  return report;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const owner = verifyOwnerKey();
  const borrower = verifyBorrowerKey();
  log(`operator keys verified (owner ${owner}, borrower ${borrower}); reading loan ${args.loanId}…`);
  const report = await runLoanCompletion({ loanId: args.loanId, dryRun: args.dryRun, owner, borrower });
  if (!args.dryRun && !report.succeeded) {
    throw new LifecycleError("report", `lifecycle incomplete: final status ${report.finalStatus}.`);
  }
}

const invokedDirectly = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (invokedDirectly) {
  main().catch((error: unknown) => {
    if (error instanceof LifecycleError) {
      console.error(`[loan:complete] FAILED ${error.message}`);
    } else {
      console.error(`[loan:complete] FAILED with unexpected error: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}`);
    }
    process.exit(1);
  });
}

