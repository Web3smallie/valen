/**
 * POST /verify/borrower tests over Fastify inject (no sockets).
 *
 * HTTP behavior (validation, status codes, rate limiting, concurrency,
 * budget, error hygiene) runs against a mocked getBorrowerTrust — the
 * verifier's own B1-B9 logic is covered by the valen-verifier package
 * suites. The SSRF card-fetch wrapper is exercised for real, including
 * proof that the route always wires it (never the global fetch path).
 */
import Fastify from "fastify";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildVerifyDeps,
  clientIp,
  RateLimiter,
  restrictedCardFetch,
  Semaphore,
  summarizeVerify,
  validateVerifyInput,
  verifyRoutes,
  withBudget,
  VerifyTimeoutError,
} from "../routes/verify.js";
import { getBorrowerTrust } from "../lib/queries/borrowerTrust.js";

vi.mock("../lib/queries/borrowerTrust.js", () => ({
  getBorrowerTrust: vi.fn(),
  liveBorrowerDeps: vi.fn(() => ({})),
}));

const mockedTrust = vi.mocked(getBorrowerTrust);

const WALLET = "0x786d491Fb520F3D9D9c7e62156C879fe52d6921E";
const PUBKEY = "04" + "ab".repeat(64);

type Check = { name: string; verdict: "PASS" | "FAIL" | "INCONCLUSIVE" };

function verdictFixture(checks: { identity: Check[]; agent: Check[] }, extras: Record<string, unknown> = {}) {
  const shape = (list: Check[]) => list.map((c) => ({ name: c.name, verdict: c.verdict, rows: [], notes: [] as string[] }));
  const identityOk = checks.identity.length > 0 && checks.identity.every((c) => c.verdict === "PASS");
  const agentOk = checks.agent.length > 0 && checks.agent.every((c) => c.verdict === "PASS");
  return {
    verifiedBorrower: identityOk && agentOk,
    identity: { verdict: identityOk ? "PASS" : "FAIL", checks: shape(checks.identity) },
    valenAgent: { verdict: agentOk ? "PASS" : "FAIL", agentId: agentOk ? "1" : null, checks: shape(checks.agent) },
    recipientApproval: { approved: null, label: null, categoryHex: null, checks: [] },
    operatorAccount: "4Test",
    tokenId: "1574",
    cardHash: "ab".repeat(32),
    concordiumBlock: "finalized #1",
    arcBlock: "finalized #2",
    limits: [],
    concordiumCrossCheck: null,
    nextSteps: [],
    ...extras,
  } as never;
}

const PASS_VERDICT = () =>
  verdictFixture({
    identity: [
      { name: "B1-chain-id", verdict: "PASS" },
      { name: "B2-key-derivation", verdict: "PASS" },
      { name: "B3-cis8-binding", verdict: "PASS" },
    ],
    agent: [{ name: "B7-agent-registry", verdict: "PASS" }],
  });

async function buildApp(overrides: Parameters<typeof verifyRoutes>[1] = {}) {
  const app = Fastify({ logger: false });
  await app.register(verifyRoutes, overrides);
  await app.ready();
  return app;
}

beforeEach(() => {
  mockedTrust.mockReset();
});

describe("POST /verify/borrower outcomes", () => {
  it("returns the full verdict for the registered borrower", async () => {
    mockedTrust.mockResolvedValueOnce(PASS_VERDICT());
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: "POST",
        url: "/verify/borrower",
        payload: { wallet: WALLET, publicKey: PUBKEY },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as Record<string, unknown>;
      expect(body["verifiedBorrower"]).toBe(true);
      expect(body["summary"]).toBe("verified");
      expect(body["input"]).toEqual({ wallet: WALLET, publicKey: PUBKEY });
      expect(mockedTrust).toHaveBeenCalledTimes(1);
      const [input, deps, options] = mockedTrust.mock.calls[0] as unknown as [Record<string, string>, Record<string, unknown>, Record<string, unknown>];
      expect(input).toEqual({ wallet: WALLET, publicKey: PUBKEY });
      expect(options["includeCrossCheck"]).toBe(true);
      expect(typeof deps["fetchFn"]).toBe("function");
    } finally {
      await app.close();
    }
  });

  it("returns FAIL verdicts with 200 and a static summary (unknown wallet)", async () => {
    mockedTrust.mockResolvedValueOnce(
      verdictFixture({
        identity: [{ name: "B3-cis8-binding", verdict: "FAIL" }],
        agent: [{ name: "B7-agent-registry", verdict: "FAIL" }],
      })
    );
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: "POST",
        url: "/verify/borrower",
        payload: { wallet: "0x0000000000000000000000000000000000000001", publicKey: PUBKEY },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json() as Record<string, unknown>;
      expect(body["verifiedBorrower"]).toBe(false);
      expect(body["summary"]).toBe("not verified: B3-cis8-binding — no active CIS-8 binding for this key");
    } finally {
      await app.close();
    }
  });

  it("distinguishes inconclusive from failure and never upgrades it", async () => {
    mockedTrust.mockResolvedValueOnce(
      verdictFixture({
        identity: [{ name: "B3-cis8-binding", verdict: "INCONCLUSIVE" }],
        agent: [{ name: "B7-agent-registry", verdict: "PASS" }],
      })
    );
    const app = await buildApp();
    try {
      const res = await app.inject({ method: "POST", url: "/verify/borrower", payload: { wallet: WALLET, publicKey: PUBKEY } });
      expect(res.statusCode).toBe(200);
      const body = res.json() as Record<string, unknown>;
      expect(body["verifiedBorrower"]).toBe(false);
      expect(body["summary"]).toBe("inconclusive: B3-cis8-binding could not be read; retry");
    } finally {
      await app.close();
    }
  });

  it("passes cross-chain disagreement through without changing the verdict", async () => {
    const base: Record<string, unknown> = PASS_VERDICT() as unknown as Record<string, unknown>;
    const withDisagreement = { ...base, concordiumCrossCheck: { status: "compared", agreement: false } };
    mockedTrust.mockResolvedValueOnce(withDisagreement as never);
    const app = await buildApp();
    try {
      const res = await app.inject({ method: "POST", url: "/verify/borrower", payload: { wallet: WALLET, publicKey: PUBKEY } });
      const body = res.json() as Record<string, unknown>;
      expect(body["verifiedBorrower"]).toBe(true);
      expect((body["concordiumCrossCheck"] as Record<string, unknown>)["agreement"]).toBe(false);
    } finally {
      await app.close();
    }
  });
});

describe("input validation", () => {
  it.each([
    ["missing body fields", {}, "wallet"],
    ["bad wallet", { wallet: "0x123", publicKey: PUBKEY }, "wallet"],
    ["non-string wallet", { wallet: 42, publicKey: PUBKEY }, "wallet"],
    ["missing key", { wallet: WALLET }, "publicKey"],
    ["short key", { wallet: WALLET, publicKey: "04ab" }, "publicKey"],
    ["non-hex key", { wallet: WALLET, publicKey: "zz".repeat(64) }, "publicKey"],
    ["oversized key", { wallet: WALLET, publicKey: "ab".repeat(2000) }, "publicKey"],
  ])("rejects %s with 400 without calling the verifier", async (_label, payload, field) => {
    const app = await buildApp();
    try {
      const res = await app.inject({ method: "POST", url: "/verify/borrower", payload });
      expect(res.statusCode).toBe(400);
      expect(String((res.json() as Record<string, unknown>)["error"])).toContain(field);
      expect(mockedTrust).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("accepts bare 64-byte keys (verifier normalizes)", () => {
    expect(validateVerifyInput({ wallet: WALLET, publicKey: "ab".repeat(64) }).publicKey).toBe("ab".repeat(64));
  });
});

describe("abuse protection", () => {
  it("rate-limits per IP with Retry-After", async () => {
    mockedTrust.mockResolvedValue(PASS_VERDICT());
    const app = await buildApp({ limiter: new RateLimiter({ maxRequests: 2, windowMs: 60000 }) });
    try {
      const headers = { "x-forwarded-for": "203.0.113.9" };
      const payload = { wallet: WALLET, publicKey: PUBKEY };
      expect((await app.inject({ method: "POST", url: "/verify/borrower", headers, payload })).statusCode).toBe(200);
      expect((await app.inject({ method: "POST", url: "/verify/borrower", headers, payload })).statusCode).toBe(200);
      const limited = await app.inject({ method: "POST", url: "/verify/borrower", headers, payload });
      expect(limited.statusCode).toBe(429);
      expect(limited.headers["retry-after"]).toBeDefined();
      // A different IP is unaffected.
      const other = await app.inject({
        method: "POST", url: "/verify/borrower",
        headers: { "x-forwarded-for": "198.51.100.7" }, payload,
      });
      expect(other.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("sheds load with 503 when all verification slots are busy", async () => {
    let release!: () => void;
    const gate = new Promise<never>((_, reject) => {
      release = () => reject(new Error("test releases the gate"));
    });
    mockedTrust.mockReturnValue(gate as never);
    const app = await buildApp({ semaphore: new Semaphore(1), budgetMs: 5000 });
    try {
      const payload = { wallet: WALLET, publicKey: PUBKEY };
      const first = app.inject({ method: "POST", url: "/verify/borrower", payload });
      await new Promise((resolve) => setTimeout(resolve, 50));
      const shed = await app.inject({ method: "POST", url: "/verify/borrower", payload });
      expect(shed.statusCode).toBe(503);
      release();
      const done = await first;
      expect([502, 504]).toContain(done.statusCode);
    } finally {
      await app.close();
    }
  });

  it("enforces the request budget with 504", async () => {
    mockedTrust.mockReturnValue(new Promise(() => {}) as never);
    const app = await buildApp({ budgetMs: 40 });
    try {
      const res = await app.inject({ method: "POST", url: "/verify/borrower", payload: { wallet: WALLET, publicKey: PUBKEY } });
      expect(res.statusCode).toBe(504);
    } finally {
      await app.close();
    }
  });
});

describe("error hygiene", () => {
  it("maps verifier failures to generic 502s without internals", async () => {
    mockedTrust.mockRejectedValueOnce(new Error("boom: VALEN_MCP_AUTH_TOKEN=topsecret stack at gRPC"));
    const app = await buildApp();
    try {
      const res = await app.inject({ method: "POST", url: "/verify/borrower", payload: { wallet: WALLET, publicKey: PUBKEY } });
      expect(res.statusCode).toBe(502);
      expect(res.body).not.toContain("boom");
      expect(res.body).not.toContain("topsecret");
      expect(res.body).not.toContain("VALEN_MCP_AUTH_TOKEN");
    } finally {
      await app.close();
    }
  });
});

describe("SSRF card-fetch wrapper", () => {
  it("delegates allowlisted hosts with the original init intact", async () => {
    const calls: Array<{ url: unknown; init: unknown }> = [];
    const stub = vi.fn(async (url: unknown, init: unknown) => {
      calls.push({ url, init });
      return new Response("{}", { status: 200 });
    });
    vi.stubGlobal("fetch", stub);
    try {
      const init = { redirect: "error" } as RequestInit;
      const res = await restrictedCardFetch("https://raw.githubusercontent.com/org/card.json", init);
      expect(res.status).toBe(200);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe("https://raw.githubusercontent.com/org/card.json");
      expect(calls[0]?.init).toBe(init);
      await restrictedCardFetch("https://RAW.GITHUBUSERCONTENT.COM/org/card.json");
      expect(calls).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects non-allowlisted hosts without fetching", async () => {
    await expect(restrictedCardFetch("https://evil.example/abcdef1234567890abcdef1234567890abcdef12/card.json")).rejects.toThrow(
      /not permitted/
    );
    await expect(restrictedCardFetch("https://raw.githubusercontent.com.evil.example/x")).rejects.toThrow(/not permitted/);
    await expect(restrictedCardFetch("not-a-url")).rejects.toThrow();
  });

  it("is always the fetch wired into verification deps", () => {
    expect(buildVerifyDeps().fetchFn).toBe(restrictedCardFetch);
    expect(buildVerifyDeps({} as never).fetchFn).toBe(restrictedCardFetch);
  });
});

describe("helpers", () => {
  it("withBudget resolves fast tasks and times out slow ones", async () => {
    await expect(withBudget(Promise.resolve(7), 100)).resolves.toBe(7);
    await expect(withBudget(new Promise(() => {}), 20)).rejects.toBeInstanceOf(VerifyTimeoutError);
  });

  it("clientIp prefers X-Forwarded-For then socket ip", () => {
    expect(clientIp({ headers: { "x-forwarded-for": "203.0.113.9, 70.0.0.1" }, ip: "10.0.0.1" } as never)).toBe("203.0.113.9");
    expect(clientIp({ headers: {}, ip: "10.0.0.1" } as never)).toBe("10.0.0.1");
  });

  it("summarizeVerify mirrors the MCP summary contract", () => {
    expect(summarizeVerify(PASS_VERDICT() as never)).toBe("verified");
  });
});
