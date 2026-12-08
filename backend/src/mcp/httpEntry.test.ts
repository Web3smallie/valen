/**
 * HTTP transport tests: the real node:http stack, the real
 * StreamableHTTPServerTransport (stateless), and a stub-backed MCP
 * server on an ephemeral loopback port. No chain access, no secrets.
 */
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createMcpServer } from "./server.js";
import {
  createRequestHandler,
  isBearerAuthorized,
  isHostAllowed,
  isOriginAllowed,
  parseHostHeader,
} from "./httpEntry.js";

const TOKEN = "test-token-abcdef";
const CHAIN_ID = 5042002;

function stubDeps() {
  return {
    queries: {
      getAgentByWallet: (async () => ({ ok: true, data: {} })) as never,
      getAgentCredit: (async () => ({ ok: true, data: {} })) as never,
      getAgentCreditCore: (async () => ({ ok: true, data: {} })) as never,
      getAgentOutstanding: (async () => ({})) as never,
      getAgentReservation: (async () => 0n) as never,
      scanAgentLoanTotals: (async () => ({})) as never,
      getLoanDetail: (async () => ({ ok: true, data: {} })) as never,
      getLoanRepayment: (async () => ({ ok: true, data: {} })) as never,
      getPoolStatus: (async () => ({
        idleLedger: "1",
        reserve: { available: false, balance: null, balanceFormatted: null },
      })) as never,
      prepareLoanCalldata: (async () => ({ ok: true, data: {} })) as never,
      getBorrowerTrust: (async () => ({})) as never,
    },
    detectedAbiVersion: "V3",
    loanRegistryAddress: "0x253B68c7a2D646561387Dc0958A6C176a30a6f8d",
    chainId: CHAIN_ID,
    finalizedArcBlock: async () => 1n,
    recipientApproval: async () => ({ approved: true }),
  } as never;
}

describe("request gates (pure)", () => {
  it("parses Host headers including ports and brackets", () => {
    expect(parseHostHeader("example.onrender.com")).toBe("example.onrender.com");
    expect(parseHostHeader("Example.ONRENDER.com:443")).toBe("example.onrender.com");
    expect(parseHostHeader("[::1]:8080")).toBe("::1");
    expect(parseHostHeader(undefined)).toBeNull();
    expect(parseHostHeader("")).toBeNull();
    expect(parseHostHeader("[::1")).toBeNull();
  });

  it("allows configured hosts plus loopback only", () => {
    const configured = ["svc.onrender.com"];
    expect(isHostAllowed("svc.onrender.com", configured)).toBe(true);
    expect(isHostAllowed("localhost", configured)).toBe(true);
    expect(isHostAllowed("127.0.0.1", configured)).toBe(true);
    expect(isHostAllowed("::1", configured)).toBe(true);
    expect(isHostAllowed("evil.example", configured)).toBe(false);
    expect(isHostAllowed("svc.onrender.com.attacker", configured)).toBe(false);
    expect(isHostAllowed(null, configured)).toBe(false);
  });

  it("allows absent Origin, constrains present Origin", () => {
    const configured = ["svc.onrender.com"];
    expect(isOriginAllowed(undefined, configured)).toBe(true);
    expect(isOriginAllowed("", configured)).toBe(true);
    expect(isOriginAllowed("https://svc.onrender.com", configured)).toBe(true);
    expect(isOriginAllowed("https://svc.onrender.com.evil", configured)).toBe(false);
    expect(isOriginAllowed("https://evil.example", configured)).toBe(false);
    expect(isOriginAllowed("http://svc.onrender.com", configured)).toBe(false);
    expect(isOriginAllowed("http://localhost:5173", configured)).toBe(true);
    expect(isOriginAllowed("not-a-url", configured)).toBe(false);
  });

  it("verifies bearer tokens without leaking via comparison", () => {
    expect(isBearerAuthorized("Bearer test-token-abcdef", TOKEN)).toBe(true);
    expect(isBearerAuthorized(undefined, TOKEN)).toBe(false);
    expect(isBearerAuthorized("", TOKEN)).toBe(false);
    expect(isBearerAuthorized("Bearer ", TOKEN)).toBe(false);
    expect(isBearerAuthorized("Bearer wrong", TOKEN)).toBe(false);
    expect(isBearerAuthorized("Bearer test-token-abcdef ", TOKEN)).toBe(true);
    expect(isBearerAuthorized("Basic dGVzdA==", TOKEN)).toBe(false);
    expect(isBearerAuthorized("bearer test-token-abcdef", TOKEN)).toBe(false);
  });
});

describe("env getters for the HTTP entry", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("parses ports strictly with a default", async () => {
    const { getHttpPort } = await import("./env.js");
    delete process.env.PORT;
    expect(getHttpPort()).toBe(3000);
    process.env.PORT = "8080";
    expect(getHttpPort()).toBe(8080);
    process.env.PORT = "abc";
    expect(() => getHttpPort()).toThrow(/not a number/);
    process.env.PORT = "99999";
    expect(() => getHttpPort()).toThrow(/out of range/);
  });

  it("requires a non-blank bearer token", async () => {
    const { getMcpAuthToken } = await import("./env.js");
    delete process.env.VALEN_MCP_AUTH_TOKEN;
    expect(() => getMcpAuthToken()).toThrow(/not set/);
    process.env.VALEN_MCP_AUTH_TOKEN = "   ";
    expect(() => getMcpAuthToken()).toThrow(/not set/);
    process.env.VALEN_MCP_AUTH_TOKEN = "tok";
    expect(getMcpAuthToken()).toBe("tok");
  });

  it("collects configured hosts from Render and operator extras", async () => {
    const { getConfiguredHosts } = await import("./env.js");
    delete process.env.RENDER_EXTERNAL_HOSTNAME;
    delete process.env.VALEN_MCP_ALLOWED_HOSTS;
    expect(getConfiguredHosts()).toEqual([]);
    process.env.RENDER_EXTERNAL_HOSTNAME = "Svc.Onrender.Com";
    process.env.VALEN_MCP_ALLOWED_HOSTS = "a.example, ,b.example";
    expect(getConfiguredHosts()).toEqual(["svc.onrender.com", "a.example", "b.example"]);
  });
});

describe("HTTP stack over loopback (real transports)", () => {
  let httpServer: HttpServer | null = null;
  let baseUrl = "";
  const savedProxy = { ...process.env };

  beforeEach(async () => {
    // Keep loopback direct even when the ambient env proxies everything.
    process.env.NO_PROXY = "localhost,127.0.0.1";
    process.env.no_proxy = "localhost,127.0.0.1";
    const handler = createRequestHandler({
      createServer: () => createMcpServer(stubDeps()),
      expectedToken: TOKEN,
      configuredHosts: [],
      chainId: CHAIN_ID,
    });
    httpServer = createServer((req, res) => {
      handler(req, res).catch(() => {
        if (!res.headersSent) {
          res.writeHead(500);
          res.end("{}");
        }
      });
    });
    await new Promise<void>((resolve) => httpServer?.listen(0, "127.0.0.1", () => resolve()));
    const address = httpServer?.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterEach(async () => {
    process.env = { ...savedProxy };
    if (httpServer !== null) {
      await new Promise<void>((resolve) => httpServer?.close(() => resolve()));
      httpServer = null;
    }
  });

  it("serves an open health endpoint with no secrets", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ status: "ok", service: "valen-mcp", chainId: CHAIN_ID });
    expect(JSON.stringify(body)).not.toContain(TOKEN);
  });

  it("rejects unauthenticated and wrong-token MCP requests", async () => {
    const noAuth = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("www-authenticate")).toContain("Bearer");
    const wrong = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer wrong" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).not.toContain(TOKEN);
  });

  it("rejects untrusted Host and Origin headers", async () => {
    const badOrigin = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${TOKEN}`,
        origin: "https://evil.example",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(badOrigin.status).toBe(403);
  });

  it("answers 404 off-path and 405 off-method", async () => {
    expect((await fetch(`${baseUrl}/nope`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/mcp`, { method: "PUT" })).status).toBe(405);
  });

  it("lists all six tools over an authenticated MCP session", async () => {
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
    });
    const client = new Client({ name: "http-probe", version: "0.0.0" });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual(
        [
          "valen_check_borrower_trust",
          "valen_get_credit",
          "valen_get_loan",
          "valen_get_repayment",
          "valen_pool_status",
          "valen_prepare_loan",
        ].sort()
      );
    } finally {
      await client.close().catch(() => undefined);
    }
  });

  it("runs a tool call through HTTP and returns stub data", async () => {
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TOKEN}` } },
    });
    const client = new Client({ name: "http-probe", version: "0.0.0" });
    try {
      await client.connect(transport);
      const result = await client.callTool({ name: "valen_pool_status", arguments: {} });
      expect(result.isError).not.toBe(true);
      const content = result.content as Array<{ type: string; text: string }>;
      expect(content[0]?.type).toBe("text");
      expect(JSON.parse(content[0]?.text ?? "{}")).toMatchObject({ idleLedger: "1" });
    } finally {
      await client.close().catch(() => undefined);
    }
  });
});
