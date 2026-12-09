/**
 * Lifecycle planner tests: argument parsing, step decisions over every
 * loan state, and report rendering. Pure functions only — nothing here
 * touches the chain, signs, or broadcasts.
 */
import { describe, expect, it } from "vitest";
import {
  formatReport,
  LifecycleError,
  parseArgs,
  planLifecycle,
  type LoanSnapshot,
} from "./completeLoan.js";

const OWNER = "0xB0E8Ba6aFe21371AD4001e611224FC200FD10144";
const BORROWER = "0x786d491Fb520F3D9D9c7e62156C879fe52d6921E";
const VAULT = "0x6F77979c0e2f6f8073FD6555c9A9d5883786AE19";

function snapshot(overrides: Partial<LoanSnapshot> = {}): LoanSnapshot {
  return {
    chainId: 5042002,
    status: 0,
    agentId: 1n,
    borrower: BORROWER as `0x${string}`,
    lender: "0x0000000000000000000000000000000000000000",
    principal: 1000000n,
    due: 1100000n,
    creditWallet: BORROWER as `0x${string}`,
    expiresAt: 9999999999n,
    nowSec: 1000000000n,
    registryOwner: OWNER as `0x${string}`,
    vaultOwner: OWNER as `0x${string}`,
    poolOwner: OWNER as `0x${string}`,
    poolVault: VAULT as `0x${string}`,
    idle: 10000000n,
    activeCount: 1n,
    maxActive: 150n,
    milestones: [{ amount: 1000000n, released: false }],
    borrowerBalance: 18949513n,
    creditWalletBalance: 18949513n,
    allowance: 0n,
    recovered: 0n,
    finalized: false,
    poolBalance: 20000000n,
    ...overrides,
  };
}

const modes = (plan: ReturnType<typeof planLifecycle>) =>
  [plan.fund.mode, plan.release.mode, plan.approve.mode, plan.repay.mode, plan.reconcile.mode].join(",");

describe("parseArgs", () => {
  it("parses loan id with optional dry-run", () => {
    expect(parseArgs(["--loan-id", "1"])).toEqual({ loanId: 1n, dryRun: false });
    expect(parseArgs(["--loan-id", "1", "--dry-run"])).toEqual({ loanId: 1n, dryRun: true });
  });

  it("rejects missing, malformed, and unknown arguments", () => {
    expect(() => parseArgs([])).toThrow(LifecycleError);
    expect(() => parseArgs(["--loan-id"])).toThrow(LifecycleError);
    expect(() => parseArgs(["--loan-id", "x"])).toThrow(LifecycleError);
    expect(() => parseArgs(["--loan-id", "1", "--broadcast"])).toThrow(/unknown flag/);
    expect(() => parseArgs(["--help"])).toThrow(/Usage/);
  });
});

describe("planLifecycle fresh loan", () => {
  it("executes every step for a fresh Requested loan", () => {
    const plan = planLifecycle(snapshot());
    expect(modes(plan)).toBe("execute,execute,execute,execute,execute");
    expect(plan.repayAmount).toBe(1100000n);
  });
});

describe("planLifecycle idempotency", () => {
  it("skips funding once Active", () => {
    expect(modes(planLifecycle(snapshot({ status: 4 })))).toBe("skip,execute,execute,execute,execute");
  });

  it("skips released milestones", () => {
    const plan = planLifecycle(snapshot({ status: 4, milestones: [{ amount: 1000000n, released: true }] }));
    expect(plan.release).toEqual({ mode: "skip", reason: "milestone 0 already released" });
  });

  it("skips approval when allowance covers the due amount", () => {
    expect(planLifecycle(snapshot({ allowance: 1100000n })).approve.mode).toBe("skip");
  });

  it("skips approval and repayment once fully recovered", () => {
    const plan = planLifecycle(snapshot({ status: 4, recovered: 1100000n }));
    expect(plan.approve.mode).toBe("skip");
    expect(plan.repay.mode).toBe("skip");
    expect(plan.repayAmount).toBe(0n);
  });

  it("repays only the remainder after a partial recovery", () => {
    const plan = planLifecycle(snapshot({ status: 4, recovered: 100000n }));
    expect(plan.repay.mode).toBe("execute");
    expect(plan.repayAmount).toBe(1000000n);
  });

  it("skips reconciliation once finalized, otherwise executes", () => {
    expect(planLifecycle(snapshot({ finalized: true })).reconcile.mode).toBe("skip");
    expect(planLifecycle(snapshot()).reconcile.mode).toBe("execute");
  });

  it("short-circuits a repaid loan except pending reconciliation", () => {
    const done = planLifecycle(snapshot({ status: 5, recovered: 1100000n, finalized: true }));
    expect(modes(done)).toBe("skip,skip,skip,skip,skip");
    const pending = planLifecycle(snapshot({ status: 5, recovered: 1100000n, finalized: false }));
    expect(modes(pending)).toBe("skip,skip,skip,skip,execute");
  });
});

describe("planLifecycle aborts", () => {
  it.each([
    ["wrong chain", { chainId: 1 }, /wrong chain/],
    ["wrong agent", { agentId: 2n }, /agent 1/],
    ["wrong borrower", { borrower: "0x0000000000000000000000000000000000000001" }, /agent 1/],
    ["owner drift", { vaultOwner: "0x0000000000000000000000000000000000000001" }, /mismatch/],
    ["wiring drift", { poolVault: "0x0000000000000000000000000000000000000001" }, /wiring/],
    ["expired", { expiresAt: 5n, nowSec: 10n }, /expired/],
    ["pending approval", { status: 1 }, /PendingApproval/],
    ["defaulted", { status: 6 }, /unexpected loan status/],
    ["no milestones", { milestones: [] }, /no milestones/],
    ["idle shortfall", { idle: 10n }, /below principal/],
    ["pool full", { activeCount: 150n }, /max active/],
    ["borrower broke", { borrowerBalance: 10n }, /below remaining due/],
  ])("aborts on %s", (_label, overrides, message) => {
    expect(() => planLifecycle(snapshot(overrides as Partial<LoanSnapshot>))).toThrow(message);
  });
});

describe("formatReport", () => {
  it("renders hashes, amounts, balances, discrepancy, and skips", () => {
    const text = formatReport({
      loanId: "1",
      finalStatus: 5,
      succeeded: true,
      fundTx: "0xfund",
      releaseTx: "0xrelease",
      approveTx: "0xapprove",
      repayTx: "0xrepay",
      reconcileTx: "0xreconcile",
      principal: "1000000",
      due: "1100000",
      borrowerBalanceBefore: "18949513",
      borrowerBalanceAfter: "18849513",
      poolIdleBefore: "10000000",
      poolIdleAfter: "10780000",
      poolBalanceBefore: "20780000",
      poolBalanceAfter: "20780000",
      discrepancy: "0.02 USDC",
      credit: '{"activeLoans":"0"}',
      skipped: [],
    });
    for (const needle of ["LIFECYCLE COMPLETE", "0xfund", "0xreconcile", "1.00 USDC", "1.10 USDC", "0.02 USDC", "KI-1", "activeLoans"]) {
      expect(text).toContain(needle);
    }
    expect(text).not.toContain("0x0000000000000000000000000000000000000000000000000000000000000002");
  });

  it("marks incomplete runs and lists skips", () => {
    const text = formatReport({
      loanId: "1",
      finalStatus: 4,
      succeeded: false,
      fundTx: "0xfund",
      releaseTx: null,
      approveTx: null,
      repayTx: null,
      reconcileTx: null,
      principal: "1000000",
      due: "1100000",
      borrowerBalanceBefore: "18949513",
      borrowerBalanceAfter: "18949513",
      poolIdleBefore: "10000000",
      poolIdleAfter: "9000000",
      poolBalanceBefore: "20780000",
      poolBalanceAfter: "19780000",
      discrepancy: "$0.00",
      credit: "unavailable",
      skipped: ["release: milestone 0 already released"],
    });
    expect(text).toContain("INCOMPLETE");
    expect(text).toContain("release: milestone 0 already released");
  });
});
