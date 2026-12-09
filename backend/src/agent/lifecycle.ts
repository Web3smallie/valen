/**
 * Unified borrowing lifecycle: `npm run agent:lifecycle [-- --dry-run] [--principal-usdc N]`
 * (local demo command, run from backend/). One command drives the complete
 * journey — Concordium identity verification, trust assessment, credit
 * decision, loan request, pool funding, milestone release, repayment, and
 * pool reconciliation — by COORDINATING the existing pieces, not by
 * shelling out to unrelated scripts:
 *
 * - Assessment reuses runBorrowerWorkflow (identity, trust, credit, pool,
 *   policy decision, preparation, and — when live — the signed request).
 * - Target selection is explicit: a fresh broadcast completes the new
 *   loan; a guard refusal with exactly one open loan completes THAT loan
 *   instead of requesting another; anything ambiguous stops loudly.
 * - Completion reuses runLoanCompletion (fund → release → approve →
 *   repay → reconcile with per-step simulation, confirmation, and
 *   idempotent skips).
 *
 * Safety is unchanged from the parts: pinned identities, policy engine,
 * open-loan guard, allowlisted submission targets, fresh nonces,
 * receipt confirmation, and owner-action boundaries all still apply.
 * Dry-run performs assessment plus a completion rehearsal with zero
 * broadcasts. Keys come from backend/.env and are never printed.
 */
import "./env.js";
import { pathToFileURL } from "node:url";
import { fetchAgentLoanStats, fetchLoanViews, MAX_LOAN_SCAN } from "../lib/loanEvents.js";
import { isTerminalStatus } from "../lib/queries/loanScan.js";
import { MAX_BORROW_RAW, runBorrowerWorkflow, type WorkflowSummary } from "./workflow.js";
import { resolveValenMcpRemote, type ValenMcpRemote } from "./worker.js";
import {
  emptyProgress,
  LifecycleError,
  runLoanCompletion,
  verifyBorrowerKey,
  verifyOwnerKey,
  type CompletionProgress,
  type LifecycleReport,
} from "./completeLoan.js";

const BORROWER_AGENT_ID = 1n;

function log(message: string): void {
  console.log(`[agent:lifecycle] ${message}`);
}

export interface LifecycleArgs {
  readonly dryRun: boolean;
  readonly principalRaw?: bigint;
}

export function parseLifecycleArgs(argv: readonly string[]): LifecycleArgs {
  let dryRun = false;
  let principalRaw: bigint | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--principal-usdc") {
      const raw = argv[i + 1];
      if (raw === undefined || !/^\d+$/.test(raw) || BigInt(raw) <= 0n) {
        throw new LifecycleError("args", "--principal-usdc needs a positive integer (whole USDC).");
      }
      principalRaw = BigInt(raw) * 1000000n;
      if (principalRaw > MAX_BORROW_RAW) {
        throw new LifecycleError("args", `--principal-usdc exceeds the ${MAX_BORROW_RAW / 1000000n} USDC safety cap.`);
      }
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      throw new LifecycleError(
        "args",
        "Usage: npm run agent:lifecycle [-- --dry-run] [--principal-usdc N]. Full borrow-to-repay lifecycle."
      );
    } else {
      throw new LifecycleError("args", `unknown flag "${arg}". See --help.`);
    }
  }
  return { dryRun, principalRaw };
}

/**
 * Open (non-terminal) loan ids for the borrower, oldest first. Read-only.
 * Fails closed when enumeration could be truncated.
 */
export async function fetchOpenAgentLoanIds(agentId: bigint): Promise<bigint[]> {
  const stats = await fetchAgentLoanStats(agentId);
  if (stats.loanIds.length >= MAX_LOAN_SCAN) {
    throw new LifecycleError("assess", "open-loan enumeration capped; refusing to guess.");
  }
  if (stats.loanIds.length === 0) return [];
  const views = await fetchLoanViews(stats.loanIds);
  return views
    .filter(({ view }) => view.agentId === agentId && !isTerminalStatus(view.status))
    .map(({ loanId }) => loanId)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export type CompletionTarget =
  | { readonly action: "complete"; readonly loanId: bigint; readonly note: string }
  | { readonly action: "stop"; readonly reason: string };

/**
 * Decide what (if anything) the completion phase should run, given the
 * assessment outcome and live chain state. Pure: fully unit-testable.
 * Never invents a loan id and never completes more than one loan.
 */
export function selectCompletionTarget(input: {
  readonly live: boolean;
  readonly decision: "borrow" | "refuse";
  readonly broadcast: boolean;
  readonly newLoanId: string | null;
  readonly openIds: readonly bigint[];
}): CompletionTarget {
  if (input.broadcast && input.newLoanId !== null) {
    if (!/^\d+$/.test(input.newLoanId)) {
      return { action: "stop", reason: `broadcast reported a malformed loan id (${input.newLoanId}).` };
    }
    return { action: "complete", loanId: BigInt(input.newLoanId), note: "newly requested loan" };
  }
  if (input.decision === "borrow" && !input.broadcast) {
    if (input.openIds.length === 1) {
      return {
        action: "complete",
        loanId: input.openIds[0] as bigint,
        note: "existing open loan (no duplicate request submitted)",
      };
    }
    if (input.openIds.length === 0) {
      return input.live
        ? { action: "stop", reason: "live run broadcast nothing and no open loan exists; see workflow output." }
        : { action: "stop", reason: "dry-run: nothing to complete (a live run would request a new loan first)." };
    }
    return {
      action: "stop",
      reason: `${input.openIds.length} open loans; ambiguous which to complete. Resolve manually.`,
    };
  }
  return { action: "stop", reason: "borrowing refused by policy; nothing to complete." };
}

export interface LifecycleOutcome {
  readonly dryRun: boolean;
  readonly assessment: WorkflowSummary;
  readonly openLoanIds: readonly string[];
  readonly target: CompletionTarget;
  readonly completion: LifecycleReport | null;
  readonly completionError: string | null;
  readonly progress: CompletionProgress;
}

export interface LifecycleOptions {
  readonly dryRun: boolean;
  readonly principalRaw?: bigint;
  readonly valenMcp?: ValenMcpRemote;
}

/**
 * Run assessment, select the completion target, and run completion.
 * Assessment failures throw (nothing to coordinate); completion failures
 * are captured into the outcome with partial progress preserved.
 */
export async function runLifecycle(options: LifecycleOptions): Promise<LifecycleOutcome> {
  const live = !options.dryRun;
  const owner = verifyOwnerKey();
  const borrower = verifyBorrowerKey();
  log(`operator keys verified (owner ${owner}, borrower ${borrower}).`);
  log(`assessment starting (mode=${live ? "live" : "dry-run"})…`);
  const assessment = await runBorrowerWorkflow({
    live,
    requireNoOpenLoans: live,
    principalRaw: options.principalRaw,
    valenMcp: options.valenMcp,
  });
  log(`assessment done: decision=${assessment.decision.decision} broadcast=${assessment.broadcast}.`);
  const openIds = await fetchOpenAgentLoanIds(BORROWER_AGENT_ID);
  log(`open loans for agent 1: ${openIds.length === 0 ? "none" : openIds.map(String).join(", ")}.`);
  const target = selectCompletionTarget({
    live,
    decision: assessment.decision.decision,
    broadcast: assessment.broadcast,
    newLoanId: assessment.loanId,
    openIds,
  });
  if (target.action === "stop") {
    log(`stopping: ${target.reason}`);
    return {
      dryRun: options.dryRun,
      assessment,
      openLoanIds: openIds.map(String),
      target,
      completion: null,
      completionError: null,
      progress: emptyProgress(),
    };
  }
  log(`completion target: loan ${target.loanId} (${target.note}).`);
  const progress = emptyProgress();
  try {
    const owner = verifyOwnerKey();
    const borrower = verifyBorrowerKey();
    const completion = await runLoanCompletion({
      loanId: target.loanId,
      dryRun: options.dryRun,
      owner,
      borrower,
      progress,
    });
    return {
      dryRun: options.dryRun,
      assessment,
      openLoanIds: openIds.map(String),
      target,
      completion,
      completionError: null,
      progress,
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      dryRun: options.dryRun,
      assessment,
      openLoanIds: openIds.map(String),
      target,
      completion: null,
      completionError: detail.slice(0, 500),
      progress,
    };
  }
}

function fmtRecord(record: unknown): string {
  return JSON.stringify(record ?? null).slice(0, 400);
}

/** Render the unified 14-point lifecycle report. Pure. */
export function formatLifecycleReport(outcome: LifecycleOutcome): string {
  const a = outcome.assessment;
  // The workflow stores the whole credit tool result; figures live nested.
  const creditRoot = a.credit as Record<string, unknown>;
  const credit = (creditRoot["credit"] as Record<string, unknown> | undefined) ?? creditRoot;
  const lines = [
    `mode: ${outcome.dryRun ? "dry-run (nothing broadcast)" : "live"}`,
    `1. CIS-8 binding: owner=${String(a.identity.boundOwner ?? "missing")} status=${String(a.identity.boundStatus ?? "missing")}`,
    `2. CIS-8004 agent record: tokenId=${String(a.identity.tokenId ?? "none")} status=${String(a.identity.agentStatus ?? "missing")}`,
    `3. Agent Card: ${a.prepared !== null || a.broadcast ? "verified during assessment" : "not reached"}`,
    `4. Cross-chain trust: ${a.trustVerified ? "VERIFIED" : "NOT VERIFIED"}`,
    `5. Borrow decision: ${a.decision.decision.toUpperCase()} (${a.decision.reasons.join(" | ").slice(0, 400)})`,
    `6. Credit: limit=${String(credit["limitFormatted"] ?? "?")} available=${String(credit["availableFormatted"] ?? "?")} outstanding=${String(credit["outstandingFormatted"] ?? "?")}`,
    `7. Open loans before completion: ${outcome.openLoanIds.length === 0 ? "none" : outcome.openLoanIds.join(", ")}`,
    outcome.target.action === "complete"
      ? `8. Completion target: loan ${outcome.target.loanId} (${outcome.target.note})`
      : `8. Completion: skipped — ${outcome.target.reason}`,
  ];
  if (outcome.completion !== null) {
    const c = outcome.completion;
    lines.push(
      `9. Fund tx: ${c.fundTx ?? "(skipped)"} | release tx: ${c.releaseTx ?? "(skipped)"}`,
      `10. Approve tx: ${c.approveTx ?? "(skipped)"} | repay tx: ${c.repayTx ?? "(skipped)"} | reconcile tx: ${c.reconcileTx ?? "(skipped)"}`,
      `11. Final status: ${c.finalStatus} | principal ${c.principal} due ${c.due}`,
      `12. Borrower USDC: ${c.borrowerBalanceBefore} -> ${c.borrowerBalanceAfter} | pool idle: ${c.poolIdleBefore} -> ${c.poolIdleAfter}`,
      `13. KI-1 discrepancy: ${c.discrepancy} | credit: ${fmtRecord(c.credit)}`,
      `14. Outcome: ${c.succeeded ? "LIFECYCLE COMPLETE" : outcome.dryRun ? "DRY-RUN COMPLETE" : "INCOMPLETE"}`
    );
  } else if (outcome.completionError !== null) {
    const p = outcome.progress;
    lines.push(
      `9-14. Completion FAILED: ${outcome.completionError}`,
      `partial progress — fund=${p.fundTx ?? "none"} release=${p.releaseTx ?? "none"} approve=${p.approveTx ?? "none"} repay=${p.repayTx ?? "none"} reconcile=${p.reconcileTx ?? "none"}`
    );
  } else if (outcome.target.action === "stop") {
    lines.push(`9-14. Outcome: INCOMPLETE — stopped before completion: ${outcome.target.reason}`);
  }
  return lines.map((line) => `[agent:lifecycle] ${line}`).join("\n");
}

async function main(): Promise<void> {
  const args = parseLifecycleArgs(process.argv.slice(2));
  const valenMcp = resolveValenMcpRemote(process.env) ?? undefined;
  log(`Valen MCP: ${valenMcp === undefined ? "local stdio" : "hosted endpoint"}.`);
  const outcome = await runLifecycle({
    dryRun: args.dryRun,
    principalRaw: args.principalRaw,
    valenMcp,
  });
  console.log(formatLifecycleReport(outcome));
  if (!args.dryRun && (outcome.completion === null || !outcome.completion.succeeded)) {
    throw new Error("lifecycle incomplete: see report above.");
  }
}

const invokedDirectly = process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url;
if (invokedDirectly) {
  main().catch((error: unknown) => {
    console.error(`[agent:lifecycle] FAILED ${error instanceof Error ? error.message : String(error)}`.slice(0, 500));
    process.exit(1);
  });
}
