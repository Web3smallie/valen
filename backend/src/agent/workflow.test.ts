/**
 * Offline tests for the borrower workflow's pure logic: the borrowing
 * decision engine, the proposal builder, and receipt loan-id parsing.
 * MCP connections, signing, and submission stay live-only by design.
 */
import { describe, it, expect } from "vitest";
import { encodeAbiParameters, keccak256, pad, toHex } from "viem";
import {
  MAX_BORROW_RAW,
  buildChildEnv,
  buildLoanProposal,
  callValen,
  decideBorrow,
  parseLoanIdFromReceipt,
  type BorrowAssessmentInput,
} from "./workflow.js";

function healthyInput(overrides: Partial<BorrowAssessmentInput> = {}): BorrowAssessmentInput {
  return {
    trustVerified: true,
    availableRaw: "50000000",
    limitRaw: "50000000",
    defaultedLoans: "0",
    creditPartial: false,
    poolIdleRaw: "10000000",
    poolActiveLoans: "1",
    poolMaxActiveLoans: "150",
    principalRaw: "1000000",
    maxBorrowRaw: MAX_BORROW_RAW.toString(),
    ...overrides,
  };
}

describe("decideBorrow", () => {
  it("borrows when every rule passes, with reasons", () => {
    const decision = decideBorrow(healthyInput());
    expect(decision.decision).toBe("borrow");
    expect(decision.reasons.some((reason) => reason.startsWith("DECISION: borrow"))).toBe(true);
    expect(decision.reasons.some((reason) => reason.includes("available credit"))).toBe(true);
  });

  it("refuses unverified borrowers", () => {
    const decision = decideBorrow(healthyInput({ trustVerified: false }));
    expect(decision.decision).toBe("refuse");
    expect(decision.reasons.some((reason) => reason.includes("not verified"))).toBe(true);
  });

  it("refuses when available credit falls short", () => {
    const decision = decideBorrow(healthyInput({ availableRaw: "500000" }));
    expect(decision.decision).toBe("refuse");
    expect(decision.reasons.some((reason) => reason.includes("available credit"))).toBe(true);
  });

  it("refuses when pool idle falls short", () => {
    const decision = decideBorrow(healthyInput({ poolIdleRaw: "100" }));
    expect(decision.decision).toBe("refuse");
    expect(decision.reasons.some((reason) => reason.includes("pool idle"))).toBe(true);
  });

  it("refuses at pool capacity", () => {
    const decision = decideBorrow(healthyInput({ poolActiveLoans: "150" }));
    expect(decision.decision).toBe("refuse");
    expect(decision.reasons.some((reason) => reason.includes("at capacity"))).toBe(true);
  });

  it("refuses above the safety cap", () => {
    const decision = decideBorrow(healthyInput({ principalRaw: (MAX_BORROW_RAW + 1n).toString() }));
    expect(decision.decision).toBe("refuse");
    expect(decision.reasons.some((reason) => reason.includes("safety cap"))).toBe(true);
  });

  it("refuses borrowers with a default on record", () => {
    const decision = decideBorrow(healthyInput({ defaultedLoans: "1" }));
    expect(decision.decision).toBe("refuse");
    expect(decision.reasons.some((reason) => reason.includes("defaulted"))).toBe(true);
  });

  it("fails closed on unreadable figures", () => {
    for (const input of [
      healthyInput({ availableRaw: "bogus" }),
      healthyInput({ poolIdleRaw: "" }),
      healthyInput({ defaultedLoans: "NaN" }),
    ]) {
      expect(decideBorrow(input).decision).toBe("refuse");
    }
  });

  it("notes partial credit without refusing on core figures", () => {
    const decision = decideBorrow(healthyInput({ creditPartial: true }));
    expect(decision.decision).toBe("borrow");
    expect(decision.reasons.some((reason) => reason.includes("partial"))).toBe(true);
  });
});

describe("buildLoanProposal", () => {
  it("builds the runbook-shaped proposal with exact repayment math", () => {
    const proposal = buildLoanProposal({ principalRaw: 2_000_000n }) as Record<string, unknown>;
    expect(proposal["agentId"]).toBe("1");
    expect(proposal["principal"]).toBe("2000000");
    expect(proposal["totalRepaymentDue"]).toBe("2200000");
    expect(proposal["repaymentRateBps"]).toBe(1000);
    expect(proposal["creditWallet"]).toBe("0x786d491Fb520F3D9D9c7e62156C879fe52d6921E");
    expect(proposal["permittedRecipients"]).toEqual(["0x786d491Fb520F3D9D9c7e62156C879fe52d6921E"]);
    expect(proposal["milestoneAmounts"]).toEqual(["2000000"]);
    const budget = proposal["budget"] as Array<{ cap: string }>;
    expect(budget).toHaveLength(1);
    expect(budget[0]?.cap).toBe("2000000");
    expect(proposal["collateralAmount"]).toBe("0");
    expect("directDisbursement" in proposal).toBe(false);
  });

  it("rejects non-positive principals", () => {
    expect(() => buildLoanProposal({ principalRaw: 0n })).toThrow(/positive/);
    expect(() => buildLoanProposal({ principalRaw: -5n })).toThrow(/positive/);
  });
});

describe("callValen retry", () => {
  const text = (body: unknown) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });
  const stubClient = (impl: () => Promise<unknown>) => ({ callTool: impl }) as never;

  it("retries timeout isErrors, then returns success", async () => {
    let calls = 0;
    const client = stubClient(async () => {
      calls += 1;
      if (calls < 3) {
        return { isError: true, ...text({ error: { code: "timeout", message: "slow" } }) };
      }
      return text({ ok: true });
    });
    const result = await callValen(client, "tool", {});
    expect(result).toEqual({ ok: true });
    expect(calls).toBe(3);
  }, 15000);

  it("does not retry deterministic errors", async () => {
    let calls = 0;
    const client = stubClient(async () => {
      calls += 1;
      return { isError: true, ...text({ error: { code: "not_found", message: "missing" } }) };
    });
    await expect(callValen(client, "tool", {})).rejects.toThrow(/not_found/);
    expect(calls).toBe(1);
  });
});

describe("buildChildEnv", () => {
  it("forwards PATH, RPC URL, and proxy routing — never key material", () => {
    const child = buildChildEnv({
      PATH: "/bin",
      ARC_TESTNET_RPC_URL: "https://rpc.testnet.arc.io",
      HTTPS_PROXY: "http://proxy:8080",
      NODE_USE_ENV_PROXY: "1",
      BORROWER_PRIVATE_KEY: "secret-arc",
      DEPLOYER_PRIVATE_KEY: "secret-deployer",
      BORROWING_AGENT_CONCORDIUM_PRIVATE_KEY: "secret-ccd",
      CONCORDIUM_PRIVATE_KEY: "secret-ccd-2",
      SOME_API_SECRET: "secret-x",
    });
    expect(child).toEqual({
      PATH: "/bin",
      ARC_TESTNET_RPC_URL: "https://rpc.testnet.arc.io",
      HTTPS_PROXY: "http://proxy:8080",
      NODE_USE_ENV_PROXY: "1",
    });
    expect(JSON.stringify(child)).not.toMatch(/secret/i);
  });
});

describe("parseLoanIdFromReceipt", () => {
  function requestedLog(loanId: bigint) {
    const topics = [
      keccak256(toHex("LoanRequested(uint256,address,uint256,uint8)")),
      pad(toHex(loanId), { size: 32 }),
      pad("0x786d491Fb520F3D9D9c7e62156C879fe52d6921E", { size: 32 }),
    ];
    const data = encodeAbiParameters([{ type: "uint256" }, { type: "uint8" }], [1000000n, 0]);
    return { topics: [...topics], data };
  }

  it("extracts the loan id from a LoanRequested log", () => {
    expect(parseLoanIdFromReceipt([requestedLog(7n)])).toBe(7n);
  });

  it("skips undecodable logs and returns null when absent", () => {
    expect(parseLoanIdFromReceipt([])).toBeNull();
    expect(parseLoanIdFromReceipt([{ topics: [pad("0x1234")], data: "0x" }])).toBeNull();
    expect(parseLoanIdFromReceipt([{ topics: [pad("0x1234")], data: "0x" }, requestedLog(3n)])).toBe(3n);
  });
});
