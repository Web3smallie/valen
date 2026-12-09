/**
 * Lifecycle orchestration tests: argument parsing, completion-target
 * selection, failure capture with partial progress, and report rendering.
 * Chain, MCP, and signing boundaries are mocked; the pure coordination
 * logic and the wiring between assessment and completion are real.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  fetchOpenAgentLoanIds,
  formatLifecycleReport,
  parseLifecycleArgs,
  runLifecycle,
  selectCompletionTarget,
  type LifecycleOutcome,
} from "./lifecycle.js";
import { runBorrowerWorkflow } from "./workflow.js";
import { emptyProgress, runLoanCompletion } from "./completeLoan.js";
import { fetchAgentLoanStats, fetchLoanViews } from "../lib/loanEvents.js";

vi.mock("./workflow.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./workflow.js")>();
  return { ...actual, runBorrowerWorkflow: vi.fn() };
});
vi.mock("./completeLoan.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./completeLoan.js")>();
  return {
    ...actual,
    runLoanCompletion: vi.fn(),
    verifyOwnerKey: vi.fn(() => "0xB0E8Ba6aFe21371AD4001e611224FC200FD10144"),
    verifyBorrowerKey: vi.fn(() => "0x786d491Fb520F3D9D9c7e62156C879fe52d6921E"),
  };
});
vi.mock("../lib/loanEvents.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/loanEvents.js")>();
  return { ...actual, fetchAgentLoanStats: vi.fn(), fetchLoanViews: vi.fn() };
});

const mockedWorkflow = vi.mocked(runBorrowerWorkflow);
const mockedCompletion = vi.mocked(runLoanCompletion);
const mockedStats = vi.mocked(fetchAgentLoanStats);
const mockedViews = vi.mocked(fetchLoanViews);

const OWNER = "0xB0E8Ba6aFe21371AD4001e611224FC200FD10144";
const BORROWER = "0x786d491Fb520F3D9D9c7e62156C879fe52d6921E";

function assessment(overrides: Record<string, unknown> = {}) {
  return {
    valenTools: ["valen_get_credit"],
    concordiumTools: 3,
    identity: { boundOwner: "4Test", boundStatus: "Active", tokenId: "1574" },
    trustVerified: true,
    credit: { credit: { limitFormatted: "$8.85", availableFormatted: "$8.85", outstandingFormatted: "$0.00" } },
    pool: {},
    decision: { decision: "borrow", reasons: ["pass: all rules"] },
    prepared: null,
    broadcast: false,
    txHash: null,
    loanId: null,
    ownerActions: [],
    ...overrides,
  } as never;
}

function completion(overrides: Record<string, unknown> = {}) {
  return {
    loanId: "7",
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
    poolBalanceAfter: "20758000",
    discrepancy: "0.02 USDC",
    credit: '{"activeLoans":"0"}',
    skipped: [],
    ...overrides,
  } as never;
}

function openLoans(ids: bigint[], statuses?: Map<bigint, number>): void {
  mockedStats.mockResolvedValue({ loanIds: [0n, ...ids], totalBorrowed: 0n, totalRepaid: 0n, activeLoans: ids.length } as never);
  mockedViews.mockResolvedValue(
    [0n, ...ids].map((loanId) => ({
      loanId,
      view: { agentId: 1n, status: statuses?.get(loanId) ?? (loanId === 0n ? 5 : 0), principal: 1000000n },
    })) as never
  );
}

beforeEach(() => {
  mockedWorkflow.mockReset();
  mockedCompletion.mockReset();
  mockedStats.mockReset();
  mockedViews.mockReset();
});

describe("parseLifecycleArgs", () => {
  it("defaults to a live run with the workflow default principal", () => {
    expect(parseLifecycleArgs([])).toEqual({ dryRun: false, principalRaw: undefined });
    expect(parseLifecycleArgs(["--dry-run"])).toEqual({ dryRun: true, principalRaw: undefined });
  });

  it("parses and caps --principal-usdc", () => {
    expect(parseLifecycleArgs(["--principal-usdc", "5"])).toEqual({ dryRun: false, principalRaw: 5000000n });
    expect(() => parseLifecycleArgs(["--principal-usdc", "0"])).toThrow(/positive integer/);
    expect(() => parseLifecycleArgs(["--principal-usdc", "11"])).toThrow(/safety cap/);
    expect(() => parseLifecycleArgs(["--nope"])).toThrow(/unknown flag/);
    expect(() => parseLifecycleArgs(["--help"])).toThrow(/Usage/);
  });
});

describe("selectCompletionTarget", () => {
  const base = { live: true, decision: "borrow" as const, broadcast: false, newLoanId: null, openIds: [] as bigint[] };

  it("completes a freshly broadcast loan", () => {
    expect(selectCompletionTarget({ ...base, broadcast: true, newLoanId: "7" })).toEqual({
      action: "complete",
      loanId: 7n,
      note: "newly requested loan",
    });
  });

  it("completes the single existing open loan instead of duplicating", () => {
    expect(selectCompletionTarget({ ...base, openIds: [1n] })).toEqual({
      action: "complete",
      loanId: 1n,
      note: "existing open loan (no duplicate request submitted)",
    });
  });

  it("stops on ambiguity, refusal, and malformed ids", () => {
    expect(selectCompletionTarget({ ...base, openIds: [1n, 2n] }).action).toBe("stop");
    expect(selectCompletionTarget({ ...base, decision: "refuse" }).action).toBe("stop");
    expect(selectCompletionTarget({ ...base, broadcast: true, newLoanId: "xyz" }).action).toBe("stop");
    expect(selectCompletionTarget({ ...base, live: false }).action).toBe("stop");
  });
});

describe("fetchOpenAgentLoanIds", () => {
  it("refuses when enumeration may be truncated", async () => {
    mockedStats.mockResolvedValue({ loanIds: Array.from({ length: 1000 }, (_, i) => BigInt(i)), totalBorrowed: 0n, totalRepaid: 0n, activeLoans: 1000 } as never);
    await expect(fetchOpenAgentLoanIds(1n)).rejects.toThrow(/capped/);
    expect(mockedViews).not.toHaveBeenCalled();
  });

  it("returns only the agent's non-terminal loans, oldest first", async () => {
    mockedStats.mockResolvedValue({ loanIds: [2n, 0n, 1n], totalBorrowed: 0n, totalRepaid: 0n, activeLoans: 1 } as never);
    mockedViews.mockResolvedValue([
      { loanId: 2n, view: { agentId: 1n, status: 0, principal: 1n } },
      { loanId: 0n, view: { agentId: 1n, status: 5, principal: 1n } },
      { loanId: 1n, view: { agentId: 9n, status: 0, principal: 1n } },
    ] as never);
    await expect(fetchOpenAgentLoanIds(1n)).resolves.toEqual([2n]);
  });
});

describe("runLifecycle coordination", () => {
  it("live broadcast flows into completion of the new loan", async () => {
    mockedWorkflow.mockResolvedValue(assessment({ broadcast: true, loanId: "7", txHash: "0xreq", prepared: {} }));
    openLoans([7n]);
    mockedCompletion.mockResolvedValue(completion());
    const outcome = await runLifecycle({ dryRun: false });
    expect(mockedWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ live: true, requireNoOpenLoans: true })
    );
    expect(mockedCompletion).toHaveBeenCalledWith(
      expect.objectContaining({ loanId: 7n, dryRun: false, owner: OWNER, borrower: BORROWER })
    );
    expect(outcome.target).toMatchObject({ action: "complete", loanId: 7n });
    expect(outcome.completion?.succeeded).toBe(true);
  });

  it("guard refusal with one open loan completes the existing loan", async () => {
    mockedWorkflow.mockResolvedValue(assessment({ broadcast: false, prepared: {} }));
    openLoans([1n]);
    mockedCompletion.mockResolvedValue(completion({ loanId: "1" }));
    const outcome = await runLifecycle({ dryRun: false });
    expect(mockedCompletion).toHaveBeenCalledWith(expect.objectContaining({ loanId: 1n }));
    expect(outcome.target).toMatchObject({ action: "complete", loanId: 1n });
  });

  it("dry-run previews completion for the existing open loan without broadcasting", async () => {
    mockedWorkflow.mockResolvedValue(assessment({ broadcast: false, prepared: {} }));
    openLoans([1n]);
    mockedCompletion.mockResolvedValue(completion({ loanId: "1", succeeded: false }));
    const outcome = await runLifecycle({ dryRun: true });
    expect(mockedWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ live: false, requireNoOpenLoans: false })
    );
    expect(mockedCompletion).toHaveBeenCalledWith(expect.objectContaining({ loanId: 1n, dryRun: true }));
    expect(outcome.dryRun).toBe(true);
  });

  it("stops without completion on refusal or ambiguity", async () => {
    mockedWorkflow.mockResolvedValue(assessment({ decision: { decision: "refuse", reasons: ["nope"] }, prepared: null }));
    openLoans([]);
    const refused = await runLifecycle({ dryRun: false });
    expect(refused.target.action).toBe("stop");
    expect(mockedCompletion).not.toHaveBeenCalled();

    mockedWorkflow.mockResolvedValue(assessment({ broadcast: false, prepared: {} }));
    openLoans([1n, 2n]);
    const ambiguous = await runLifecycle({ dryRun: false });
    expect(ambiguous.target.action).toBe("stop");
    expect(mockedCompletion).not.toHaveBeenCalled();
  });

  it("captures completion failures with partial progress instead of throwing", async () => {
    mockedWorkflow.mockResolvedValue(assessment({ broadcast: true, loanId: "7", txHash: "0xreq", prepared: {} }));
    openLoans([7n]);
    mockedCompletion.mockRejectedValueOnce(new Error("[repay] boom"));
    const outcome = await runLifecycle({ dryRun: false });
    expect(outcome.completion).toBeNull();
    expect(outcome.completionError).toContain("boom");
    expect(outcome.progress).toEqual(emptyProgress());
  });
});

describe("formatLifecycleReport", () => {
  it("renders all fourteen report sections from real shapes", () => {
    const outcome: LifecycleOutcome = {
      dryRun: false,
      assessment: assessment({ broadcast: true, loanId: "7", txHash: "0xreq", prepared: {} }),
      openLoanIds: ["7"],
      target: { action: "complete", loanId: 7n, note: "newly requested loan" },
      completion: completion(),
      completionError: null,
      progress: emptyProgress(),
    };
    const text = formatLifecycleReport(outcome);
    for (const needle of [
      "1. CIS-8 binding",
      "4Test",
      "2. CIS-8004 agent record",
      "tokenId=1574",
      "3. Agent Card",
      "4. Cross-chain trust: VERIFIED",
      "5. Borrow decision",
      "6. Credit: limit=$8.85 available=$8.85 outstanding=$0.00",
      "7. Open loans",
      "8. Completion target: loan 7",
      "9. Fund tx: 0xfund",
      "10. Approve tx",
      "11. Final status: 5",
      "12. Borrower USDC",
      "13. KI-1 discrepancy",
      "14. Outcome: LIFECYCLE COMPLETE",
    ]) {
      expect(text).toContain(needle);
    }
  });

  it("renders failure outcomes with partial progress", () => {
    const outcome: LifecycleOutcome = {
      dryRun: false,
      assessment: assessment(),
      openLoanIds: [],
      target: { action: "stop", reason: "borrowing refused by policy; nothing to complete." },
      completion: null,
      completionError: null,
      progress: emptyProgress(),
    };
    const text = formatLifecycleReport(outcome);
    expect(text).toContain("8. Completion: skipped");
    expect(text).toContain("14. Outcome: INCOMPLETE");
  });
});
