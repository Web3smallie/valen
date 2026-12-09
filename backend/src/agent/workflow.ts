/**
 * Standalone autonomous borrower-agent runtime (Agent ID 1).
 *
 * Drives the complete borrowing workflow over REAL MCP connections —
 * a spawned Valen stdio server plus the hosted Concordium registry —
 * then signs through the agent signer modules. No internal service
 * calls, no test doubles anywhere on this path.
 *
 * Safety shape:
 * - Read-only phases (identity, trust, credit, pool, assessment,
 *   preparation) run freely; NOTHING broadcasts without live:true.
 * - Dry-run (default) prints the exact prepared transaction, the
 *   decision reasoning, and pending owner actions, then stops with
 *   an explicit approval gate. Live broadcast needs `--live` AND the
 *   operator's prior approval for that specific run.
 * - Keys never appear here: signing delegates to borrowerSigner,
 *   whose errors carry addresses only.
 */
import "./env.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { decodeEventLog } from "viem";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { LoanRegistryAbi } from "../abis/LoanRegistry.js";
import { EURC_ADDRESS, contracts } from "../config/contracts.js";
import { fetchAgentLoanStats, MAX_LOAN_SCAN } from "../lib/loanEvents.js";
import { publicClient } from "../chain/publicClient.js";
import {
  BORROWER_ARC_WALLET,
  BORROWER_CONCORDIUM_ACCOUNT,
  BORROWER_PUBLIC_KEY_UNCOMPRESSED,
} from "../concordium/borrowerBinding.js";
import { confirmTransaction, submitPrepared } from "./borrowerSigner.js";

// ---------------------------------------------------------------------------
// Identity pins (existing agent; never created here)
// ---------------------------------------------------------------------------

const AGENT_ID = "1";
const VALEN_MCP_URL_NOTE = "local stdio (spawned dist/mcp/stdioEntry.js)";
const CONCORDIUM_MCP_URL = "https://agent-registry-mcp.concordium.com/mcp";
const CONCORDIUM_NETWORK = "testnet";
const CIS8_CONTRACT = { index: 12801, subindex: 0 };
const KEY_SHAPE = {
  namespace: "eip155:5042002",
  keyType: "secp256k1-uncompressed",
  publicKeyHex: BORROWER_PUBLIC_KEY_UNCOMPRESSED.toLowerCase(),
};

const EXPECTED_VALEN_TOOLS = [
  "valen_get_credit",
  "valen_get_loan",
  "valen_get_repayment",
  "valen_pool_status",
  "valen_prepare_loan",
  "valen_check_borrower_trust",
] as const;

const VALEN_TOOL_TIMEOUT_MS = 90000;
const CONCORDIUM_TOOL_TIMEOUT_MS = 30000;

/** Default borrow size and hard safety cap (raw USDC units, 6 decimals). */
export const DEFAULT_PRINCIPAL_RAW = 1_000_000n;
export const MAX_BORROW_RAW = 10_000_000n;

export class WorkflowError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkflowError";
  }
}

/** A tool answered isError: carries the machine code when the body has one. */
export class ToolCallError extends WorkflowError {
  readonly code: string | null;
  constructor(tool: string, code: string | null, message: string) {
    super(`${tool} returned isError${code === null ? "" : ` [${code}]`}: ${message.slice(0, 400)}`);
    this.name = "ToolCallError";
    this.code = code;
  }
}

/** Tool error codes worth one more attempt (transient slowness, idempotent reads). */
const RETRYABLE_TOOL_CODES = new Set(["timeout", "rpc_unavailable"]);
const TOOL_CALL_ATTEMPTS = 3;
const TOOL_RETRY_MS = 3000;

/** Connect attempts per MCP server: transient DNS/proxy blips must not kill a run. */
const CONNECT_ATTEMPTS = 3;
const CONNECT_RETRY_MS = 3000;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

// ---------------------------------------------------------------------------
// Structured logging (public values only — never key material)
// ---------------------------------------------------------------------------

export type LogFn = (message: string) => void;

function stepLog(log: LogFn, step: string, message: string, detail?: unknown): void {
  log(`[agent:workflow] [${step}] ${message}`);
  if (detail !== undefined) {
    for (const line of JSON.stringify(detail, null, 1).split("\n")) {
      log(`[agent:workflow] [${step}]   ${line}`);
    }
  }
}

// ---------------------------------------------------------------------------
// MCP plumbing (real transports only)
// ---------------------------------------------------------------------------

type McpClient = InstanceType<typeof Client>;

function valenEntryPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return join(here, "..", "..", "dist", "mcp", "stdioEntry.js");
}

/** Proxy vars forwarded so the child egresses exactly like its parent (sandbox/proxy/VPN setups). */
const PROXY_ENV_NAMES = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "NODE_USE_ENV_PROXY",
] as const;

/**
 * Child-process environment for the spawned MCP server: PATH, the RPC
 * URL, and proxy routing vars only. Key material is never forwarded
 * under any name (unit-tested).
 */
export function buildChildEnv(parent: Record<string, string | undefined>): Record<string, string> {
  const childEnv: Record<string, string> = { PATH: parent.PATH ?? "" };
  if (parent.ARC_TESTNET_RPC_URL !== undefined) {
    childEnv.ARC_TESTNET_RPC_URL = parent.ARC_TESTNET_RPC_URL;
  }
  // Proxy vars are consumed by Node's fetch stack (not server code, which
  // still reads just the allowlist) so the child egresses exactly like
  // its parent in sandbox, corporate-proxy, and VPN setups.
  for (const name of PROXY_ENV_NAMES) {
    const value = parent[name];
    if (value !== undefined) childEnv[name] = value;
  }
  return childEnv;
}

async function connectValen(
  log: LogFn,
  remote?: { url: string; authToken: string }
): Promise<{ client: McpClient; close: () => Promise<void> }> {
  if (remote !== undefined) {
    const transport = new StreamableHTTPClientTransport(new URL(remote.url), {
      requestInit: { headers: { authorization: `Bearer ${remote.authToken}` } },
    });
    const client = new Client({ name: "valen-borrower-agent", version: "1.0.0" });
    await client.connect(transport);
    return {
      client,
      close: async () => {
        await client.close().catch(() => undefined);
      },
    };
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [valenEntryPath()],
    env: buildChildEnv(process.env),
    stderr: "pipe",
  });
  const client = new Client({ name: "valen-borrower-agent", version: "1.0.0" });
  const stderr = transport.stderr;
  if (stderr !== null) {
    stderr.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString("utf8").split("\n")) {
        if (line.trim() !== "") log(`[mcp:valen:stderr] ${line.trim().slice(0, 300)}`);
      }
    });
  }
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close().catch(() => undefined);
    },
  };
}

async function connectConcordium(): Promise<{ client: McpClient; close: () => Promise<void> }> {
  const transport = new StreamableHTTPClientTransport(new URL(CONCORDIUM_MCP_URL));
  const client = new Client({ name: "valen-borrower-agent", version: "1.0.0" });
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close().catch(() => undefined);
    },
  };
}

async function connectWithRetry<T extends { close: () => Promise<void> }>(
  label: string,
  connect: () => Promise<T>
): Promise<T> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= CONNECT_ATTEMPTS; attempt += 1) {
    try {
      return await connect();
    } catch (error) {
      lastError = error;
      if (attempt < CONNECT_ATTEMPTS) {
        await sleep(CONNECT_RETRY_MS);
      }
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError);
  throw new WorkflowError(`${label} connect failed after ${CONNECT_ATTEMPTS} attempts: ${detail.slice(0, 300)}`);
}

function asRecord(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    throw new WorkflowError(`${what} is not an object`);
  }
  return value as Record<string, unknown>;
}

/** Unwrap a tools/call result envelope into its JSON payload (both servers). */
function toolJson(result: unknown, tool: string): Record<string, unknown> {
  const envelope = asRecord(result, `${tool} result`);
  if (envelope["isError"] === true) {
    const content = envelope["content"];
    let code: string | null = null;
    try {
      const first = (content as Array<unknown>)[0] as { text?: unknown };
      const body = JSON.parse(String(first?.text ?? "{}")) as { error?: { code?: unknown } };
      if (typeof body?.error?.code === "string") code = body.error.code;
    } catch {
      // fall through with code null
    }
    throw new ToolCallError(tool, code, JSON.stringify(content));
  }
  const content = envelope["content"];
  if (!Array.isArray(content) || content.length === 0) {
    throw new WorkflowError(`${tool} returned no content`);
  }
  const first = asRecord(content[0], `${tool} content[0]`);
  if (first["type"] !== "text" || typeof first["text"] !== "string") {
    throw new WorkflowError(`${tool} content[0] is not text`);
  }
  try {
    return asRecord(JSON.parse(first["text"] as string), `${tool} payload`);
  } catch (error) {
    if (error instanceof WorkflowError) throw error;
    throw new WorkflowError(`${tool} payload is not JSON`);
  }
}

/** Exported for unit tests (stub client); production passes the live MCP client. */
export async function callValen(
  client: McpClient,
  name: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= TOOL_CALL_ATTEMPTS; attempt += 1) {
    try {
      const result = await client.callTool({ name, arguments: args }, undefined, {
        timeout: VALEN_TOOL_TIMEOUT_MS,
      });
      return toolJson(result, name);
    } catch (error) {
      lastError = error;
      const retryable =
        error instanceof ToolCallError && error.code !== null && RETRYABLE_TOOL_CODES.has(error.code);
      if (!retryable || attempt >= TOOL_CALL_ATTEMPTS) throw error;
      await sleep(TOOL_RETRY_MS);
    }
  }
  throw lastError instanceof Error ? lastError : new WorkflowError(`${name} failed`);
}

async function callConcordium(
  client: McpClient,
  name: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
  const result = await client.callTool({ name, arguments: args }, undefined, {
    timeout: CONCORDIUM_TOOL_TIMEOUT_MS,
  });
  const envelope = asRecord(result, name);
  if (envelope["isError"] === true) {
    throw new WorkflowError(`${name} returned isError`);
  }
  const content = envelope["content"];
  if (!Array.isArray(content) || content.length === 0) return null;
  const first = asRecord(content[0], `${name} content[0]`);
  if (first["type"] !== "text" || typeof first["text"] !== "string") {
    throw new WorkflowError(`${name} content[0] is not text`);
  }
  const parsed: unknown = JSON.parse(first["text"] as string);
  // Null payload is meaningful on this API (no binding / no agent).
  if (parsed === null) return null;
  return asRecord(parsed, `${name} payload`);
}

function strField(record: Record<string, unknown>, name: string): string | null {
  const value = record[name];
  return typeof value === "string" ? value : null;
}

// ---------------------------------------------------------------------------
// Decision engine (pure; fully unit-tested)
// ---------------------------------------------------------------------------

export interface BorrowAssessmentInput {
  readonly trustVerified: boolean;
  readonly availableRaw: string;
  readonly limitRaw: string;
  readonly defaultedLoans: string;
  readonly creditPartial: boolean;
  readonly poolIdleRaw: string;
  readonly poolActiveLoans: string;
  readonly poolMaxActiveLoans: string;
  readonly principalRaw: string;
  readonly maxBorrowRaw: string;
}

export interface BorrowDecision {
  readonly decision: "borrow" | "refuse";
  readonly reasons: readonly string[];
}

function parseUint(raw: string): bigint | null {
  if (!/^\d+$/.test(raw)) return null;
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}

/**
 * The agent's own borrowing policy. Every rule appends its reasoning;
 * borrow requires ALL rules to pass. Fail-closed on unreadable figures.
 */
export function decideBorrow(input: BorrowAssessmentInput): BorrowDecision {
  const reasons: string[] = [];
  let ok = true;
  const refuse = (reason: string): void => {
    ok = false;
    reasons.push(`REFUSE: ${reason}`);
  };
  const pass = (reason: string): void => {
    reasons.push(`pass: ${reason}`);
  };

  if (!input.trustVerified) {
    refuse("borrower identity/registration not verified");
  } else {
    pass("identity and Valen registration verified");
  }

  const available = parseUint(input.availableRaw);
  const principal = parseUint(input.principalRaw);
  const maxBorrow = parseUint(input.maxBorrowRaw);
  if (available === null || principal === null || maxBorrow === null) {
    refuse("credit figures unreadable");
  } else {
    if (principal <= 0n) {
      refuse("principal must be positive");
    } else if (principal > maxBorrow) {
      refuse(`principal ${principal} exceeds safety cap ${maxBorrow}`);
    } else {
      pass(`principal ${principal} within safety cap ${maxBorrow}`);
    }
    if (available !== null && principal !== null) {
      if (principal > available) {
        refuse(`available credit ${available} below principal ${principal}`);
      } else {
        pass(`available credit ${available} covers principal ${principal}`);
      }
    }
  }

  const idle = parseUint(input.poolIdleRaw);
  if (idle === null || principal === null) {
    refuse("pool figures unreadable");
  } else if (principal > idle) {
    refuse(`pool idle ${idle} below principal ${principal}`);
  } else {
    pass(`pool idle ${idle} covers principal ${principal}`);
  }

  const active = parseUint(input.poolActiveLoans);
  const maxActive = parseUint(input.poolMaxActiveLoans);
  if (active === null || maxActive === null) {
    refuse("pool capacity figures unreadable");
  } else if (active >= maxActive) {
    refuse(`pool at capacity (${active}/${maxActive} active loans)`);
  } else {
    pass(`pool capacity available (${active}/${maxActive})`);
  }

  const defaulted = parseUint(input.defaultedLoans);
  if (defaulted === null) {
    refuse("default history unreadable");
  } else if (defaulted > 0n) {
    refuse(`borrower has ${defaulted} defaulted loan(s)`);
  } else {
    pass("no defaulted loans on record");
  }

  if (input.creditPartial) {
    reasons.push("note: credit history partial; decision rests on direct core figures only");
  }

  if (ok) {
    reasons.push("DECISION: borrow — all policy rules pass");
    return { decision: "borrow", reasons };
  }
  reasons.push("DECISION: refuse — see REFUSE lines above");
  return { decision: "refuse", reasons };
}

// ---------------------------------------------------------------------------
// Proposal builder (pure; mirrors the verified runbook template)
// ---------------------------------------------------------------------------

export interface LoanProposalInput {
  readonly principalRaw: bigint;
}

const ZERO_CATEGORY = "0x0000000000000000000000000000000000000000000000000000000000000000";

/** Build the 15-field V3 proposal: due = principal + 10% at 1000 bps. */
export function buildLoanProposal(input: LoanProposalInput): Record<string, unknown> {
  if (input.principalRaw <= 0n) {
    throw new WorkflowError("proposal principal must be positive");
  }
  const principal = input.principalRaw.toString();
  const due = (input.principalRaw + input.principalRaw / 10n).toString();
  return {
    agentId: AGENT_ID,
    creditWallet: BORROWER_ARC_WALLET,
    principal,
    repaymentRateBps: 1000,
    totalRepaymentDue: due,
    duration: "86400",
    purpose: "autonomous working-capital loan",
    budget: [{ categoryId: ZERO_CATEGORY, cap: principal }],
    permittedRecipients: [BORROWER_ARC_WALLET],
    milestoneAmounts: [principal],
    milestoneDescriptions: ["full disbursement"],
    collateralAmount: "0",
    collateralAsset: EURC_ADDRESS,
  };
}

// ---------------------------------------------------------------------------
// Receipt parsing (pure)
// ---------------------------------------------------------------------------

export interface ReceiptLogInput {
  readonly topics: ReadonlyArray<string>;
  readonly data: string;
}

/** Extract the LoanRequested loanId from a submission receipt, or null. */
export function parseLoanIdFromReceipt(logs: ReadonlyArray<ReceiptLogInput>): bigint | null {
  for (const log of logs) {
    try {
      const decoded = decodeEventLog({
        abi: LoanRegistryAbi,
        topics: log.topics as [`0x${string}`, ...`0x${string}`[]],
        data: log.data as `0x${string}`,
      });
      if (decoded.eventName === "LoanRequested") {
        const args = decoded.args as { loanId?: bigint };
        if (typeof args.loanId === "bigint") return args.loanId;
      }
    } catch {
      // Not a decodable registry log — keep scanning.
    }
  }
  return null;
}

/** Verdict of the open-loan live guard (fail-closed on unknown counts). */
export interface OpenLoanGuard {
  readonly ok: boolean;
  readonly reason: string | null;
}

/** Pure verdict: refuse any open loans, refuse unknown counts. */
export function evaluateOpenLoanCount(openLoans: number | null): OpenLoanGuard {
  if (openLoans === null) return { ok: false, reason: "open-loan count unavailable" };
  if (openLoans > 0) return { ok: false, reason: `${openLoans} open loan(s) already` };
  return { ok: true, reason: null };
}

/**
 * Count the borrower's non-terminal loans (pending requests included)
 * by direct getLoan enumeration: no scan budget involved. Fails closed
 * when enumeration is capped (older loans could be open, unseen).
 */
export async function checkNoOpenLoans(agentId: bigint): Promise<OpenLoanGuard> {
  const nextLoanId = (await publicClient.readContract({
    address: contracts.loanRegistry,
    abi: LoanRegistryAbi,
    functionName: "nextLoanId",
  })) as bigint;
  if (nextLoanId > BigInt(MAX_LOAN_SCAN)) return { ok: false, reason: "loan enumeration capped" };
  const stats = await fetchAgentLoanStats(agentId);
  return evaluateOpenLoanCount(stats.activeLoans);
}

// ---------------------------------------------------------------------------
// Workflow options + summary
// ---------------------------------------------------------------------------

export interface WorkflowOptions {
  /** Default 1_000_000 (1 USDC). */
  readonly principalRaw?: bigint;
  /** Default MAX_BORROW_RAW (10 USDC). */
  readonly maxBorrowRaw?: bigint;
  /** Default false: stop after preparation with an approval gate. */
  readonly live?: boolean;
  /**
   * Default false: when live, refuse unless zero open (non-terminal)
   * loans, counted by direct getLoan enumeration (no scan budget).
   */
  readonly requireNoOpenLoans?: boolean;
  /**
   * Default: spawn the local stdio server. Set to reach an
   * already-hosted Valen MCP over authenticated Streamable HTTP.
   * The token travels only in the Authorization header, never logs.
   */
  readonly valenMcp?: { readonly url: string; readonly authToken: string };
  readonly log?: LogFn;
}

export interface WorkflowSummary {
  readonly valenTools: readonly string[];
  readonly concordiumTools: number;
  readonly identity: Record<string, unknown>;
  readonly trustVerified: boolean;
  readonly credit: Record<string, unknown>;
  readonly pool: Record<string, unknown>;
  readonly decision: BorrowDecision;
  readonly prepared: Record<string, unknown> | null;
  readonly broadcast: boolean;
  readonly txHash: string | null;
  readonly loanId: string | null;
  readonly ownerActions: readonly string[];
}

// ---------------------------------------------------------------------------
// Orchestrator
// ---------------------------------------------------------------------------

export async function runBorrowerWorkflow(options: WorkflowOptions = {}): Promise<WorkflowSummary> {
  const log: LogFn = options.log ?? ((message: string) => console.log(message));
  const principalRaw = options.principalRaw ?? DEFAULT_PRINCIPAL_RAW;
  const maxBorrowRaw = options.maxBorrowRaw ?? MAX_BORROW_RAW;
  const live = options.live ?? false;
  const requireNoOpenLoans = options.requireNoOpenLoans ?? false;
  const valenMcp = options.valenMcp;
  const step = (name: string, message: string, detail?: unknown): void => stepLog(log, name, message, detail);

  if (principalRaw <= 0n) throw new WorkflowError("principal must be positive");
  if (principalRaw > maxBorrowRaw) {
    throw new WorkflowError(`principal ${principalRaw} exceeds max borrow ${maxBorrowRaw}`);
  }

  step("connect", valenMcp === undefined ? `Valen MCP: spawning local stdio server (${VALEN_MCP_URL_NOTE})` : `Valen MCP: connecting to hosted endpoint`);
  const valen = await connectWithRetry("Valen MCP", () =>
    connectValen(stepLog.bind(null, log, "connect"), valenMcp)
  );
  step("connect", "Concordium MCP: connecting to hosted registry", { url: CONCORDIUM_MCP_URL });
  const concordium = await connectWithRetry("Concordium MCP", connectConcordium);
  try {
    const valenListed = await valen.client.listTools(undefined, { timeout: 30000 });
    const valenTools = valenListed.tools.map((tool) => tool.name);
    const missing = EXPECTED_VALEN_TOOLS.filter((name) => !valenTools.includes(name));
    if (missing.length > 0) {
      throw new WorkflowError(`Valen MCP missing tools: ${missing.join(", ")}`);
    }
    step("connect", `Valen MCP connected (${valenTools.length} tools)`, { tools: valenTools });
    const ccdListed = await concordium.client.listTools(undefined, { timeout: 30000 });
    step("connect", `Concordium MCP connected (${ccdListed.tools.length} tools)`);

    // Step 1: Concordium identity + registration.
    const keyArg = {
      namespace: KEY_SHAPE.namespace,
      key_type: KEY_SHAPE.keyType,
      public_key_hex: KEY_SHAPE.publicKeyHex,
    };
    const ownerPayload = await callConcordium(concordium.client, "owner_of_key", {
      network: CONCORDIUM_NETWORK,
      external_key: keyArg,
    });
    if (ownerPayload === null) {
      throw new WorkflowError("Concordium owner_of_key: no binding for the borrower key");
    }
    const boundOwner = strField(ownerPayload, "owner");
    const boundStatus = strField(ownerPayload, "status");
    if (boundOwner !== BORROWER_CONCORDIUM_ACCOUNT) {
      throw new WorkflowError(`Concordium binding owner mismatch: ${boundOwner ?? "missing"}`);
    }
    step("step 1/11 identity", "Concordium CIS-8 binding verified", {
      owner: boundOwner,
      status: boundStatus,
    });

    // Step 2: ERC-8004 identity via the registry agent record.
    const extRef = await callConcordium(concordium.client, "agent_by_external_reference", {
      network: CONCORDIUM_NETWORK,
      external_reference: {
        contract_address: { index: CIS8_CONTRACT.index, subindex: CIS8_CONTRACT.subindex },
        kind: "Cis8",
        key: keyArg,
      },
    });
    if (extRef === null) {
      throw new WorkflowError("Concordium agent_by_external_reference: no agent for the borrower key");
    }
    const tokenId = strField(extRef, "token_id");
    if (tokenId === null) {
      throw new WorkflowError("Concordium agent record has no token_id");
    }
    const agentRecord = await callConcordium(concordium.client, "agent_of", {
      network: CONCORDIUM_NETWORK,
      token_id: tokenId,
    });
    if (agentRecord === null) {
      throw new WorkflowError(`Concordium agent_of(${tokenId}): no record`);
    }
    const agentOwner =
      strField(agentRecord, "owner_account") ?? strField(agentRecord, "owner") ?? strField(agentRecord, "agent_owner");
    const agentStatus = strField(agentRecord, "status") ?? strField(agentRecord, "state");
    if (agentOwner !== BORROWER_CONCORDIUM_ACCOUNT || agentStatus !== "Active") {
      throw new WorkflowError(
        `ERC-8004 record mismatch (owner=${agentOwner ?? "missing"}, status=${agentStatus ?? "missing"}); raw: ${JSON.stringify(agentRecord).slice(0, 400)}`
      );
    }
    step("step 2/11 erc8004", "ERC-8004 agent record verified", { tokenId, owner: agentOwner, status: agentStatus });

    // Step 3: Valen trust.
    const trust = await callValen(valen.client, "valen_check_borrower_trust", {
      wallet: BORROWER_ARC_WALLET,
      publicKey: BORROWER_PUBLIC_KEY_UNCOMPRESSED,
    });
    const trustVerified = trust["verifiedBorrower"] === true;
    step("step 3/11 trust", `Valen trust verified=${trustVerified}`, {
      verifiedBorrower: trust["verifiedBorrower"],
      concordiumCrossCheck: trust["concordiumCrossCheck"],
      nextSteps: trust["nextSteps"],
      arcBlockNumber: trust["arcBlockNumber"],
    });

    // Step 4: credit.
    const creditResult = await callValen(valen.client, "valen_get_credit", { wallet: BORROWER_ARC_WALLET });
    const credit = asRecord(creditResult["credit"], "credit");
    step("step 4/11 credit", "credit position read", {
      limit: credit["limitFormatted"],
      available: credit["availableFormatted"],
      outstanding: credit["outstandingFormatted"],
      record: credit["record"],
      partial: creditResult["partial"],
    });

    // Step 5: pool liquidity.
    const pool = await callValen(valen.client, "valen_pool_status", {});
    step("step 5/11 pool", "pool liquidity read", {
      idle: pool["idleLedgerFormatted"],
      deployed: pool["totalDeployedFormatted"],
      active: pool["activeLoanCount"],
      maxActive: pool["maxActiveLoans"],
      reserveAvailable: pool["reserveAvailable"],
    });

    // Steps 6-7: assess + decide (agent's own policy engine).
    const record = asRecord(credit["record"], "credit.record");
    const decision = decideBorrow({
      trustVerified,
      availableRaw: String(credit["available"] ?? ""),
      limitRaw: String(credit["limit"] ?? ""),
      defaultedLoans: String(record["defaultedLoans"] ?? ""),
      creditPartial: creditResult["partial"] === true,
      poolIdleRaw: String(pool["idleLedger"] ?? ""),
      poolActiveLoans: String(pool["activeLoanCount"] ?? ""),
      poolMaxActiveLoans: String(pool["maxActiveLoans"] ?? ""),
      principalRaw: principalRaw.toString(),
      maxBorrowRaw: maxBorrowRaw.toString(),
    });
    step("step 6-7/11 decide", `borrowing decision: ${decision.decision.toUpperCase()}`, {
      principalRaw: principalRaw.toString(),
      reasons: decision.reasons,
    });
    if (decision.decision !== "borrow") {
      return {
        valenTools,
        concordiumTools: ccdListed.tools.length,
        identity: { boundOwner, boundStatus, tokenId, agentOwner, agentStatus },
        trustVerified,
        credit: creditResult,
        pool,
        decision,
        prepared: null,
        broadcast: false,
        txHash: null,
        loanId: null,
        ownerActions: ["No loan prepared: borrowing refused by policy (see reasons). No owner action needed."],
      };
    }

    // Step 8: prepare.
    const proposal = buildLoanProposal({ principalRaw });
    const prepared = await callValen(valen.client, "valen_prepare_loan", { proposal });
    const warnings = Array.isArray(prepared["warnings"]) ? (prepared["warnings"] as unknown[]) : [];
    step("step 8/11 prepare", "loan request prepared (unsigned)", {
      to: prepared["to"],
      chainId: prepared["chainId"],
      value: prepared["value"],
      abiVersion: prepared["abiVersion"],
      echo: prepared["echo"],
      warnings,
    });

    const ownerActions: string[] = [];
    if (warnings.length > 0) {
      ownerActions.push(
        "Owner: review prepare warnings — unapproved recipients must be approved via approveRecipient or the request reverts."
      );
    }
    ownerActions.push(
      "Owner: after the request lands, fundFromPool (pool funding) and later releaseMilestone (attestation) are owner-only."
    );

    // Step 9: approval gate, then sign + submit only when live.
    if (!live) {
      step("GATE", "DRY RUN — exact transaction that WOULD be submitted:", {
        to: prepared["to"],
        calldata: prepared["calldata"],
        chainId: prepared["chainId"],
        value: prepared["value"],
      });
      step("GATE", "AWAITING OPERATOR APPROVAL — nothing broadcast. Re-run with live:true to sign and submit.", {
        ownerActions,
      });
      return {
        valenTools,
        concordiumTools: ccdListed.tools.length,
        identity: { boundOwner, boundStatus, tokenId, agentOwner, agentStatus },
        trustVerified,
        credit: creditResult,
        pool,
        decision,
        prepared,
        broadcast: false,
        txHash: null,
        loanId: null,
        ownerActions,
      };
    }

    if (requireNoOpenLoans) {
      const guard = await checkNoOpenLoans(BigInt(AGENT_ID));
      if (!guard.ok) {
        step("GATE", `LIVE REFUSED by open-loan guard (${guard.reason}) — nothing broadcast.`, { ownerActions });
        return {
          valenTools,
          concordiumTools: ccdListed.tools.length,
          identity: { boundOwner, boundStatus, tokenId, agentOwner, agentStatus },
          trustVerified,
          credit: creditResult,
          pool,
          decision,
          prepared,
          broadcast: false,
          txHash: null,
          loanId: null,
          ownerActions: [...ownerActions, `Owner: live submission skipped — open-loan guard refused (${guard.reason}). No action needed unless a new loan is intended.`],
        };
      }
      step("step 9/11 guard", "open-loan guard passed: no open loans");
    }

    step("step 9/11 submit", "LIVE: signing and submitting with the borrower Arc wallet");
    const hash = await submitPrepared({
      to: String(prepared["to"]),
      calldata: String(prepared["calldata"]),
      value: String(prepared["value"] ?? "0"),
    });
    const receipt = await confirmTransaction(hash);
    step("step 9/11 submit", `confirmed status=${receipt.status} block=${receipt.blockNumber}`, { hash });
    if (receipt.status !== "success") {
      throw new WorkflowError(`loan request transaction reverted: ${hash}`);
    }

    // Step 10: loan status.
    const tx = await fetchTransactionReceiptLogs(hash);
    const loanId = parseLoanIdFromReceipt(tx);
    if (loanId === null) {
      throw new WorkflowError(`submitted ${hash} but no LoanRequested event found in receipt`);
    }
    const loan = await callValen(valen.client, "valen_get_loan", { loanId: loanId.toString() });
    step("step 10/11 loan", `loan ${loanId} status read`, {
      status: loan["status"],
      statusName: loan["statusName"],
      principal: loan["principalFormatted"],
    });
    if (String(loan["statusName"] ?? "") === "PendingApproval") {
      ownerActions.push("Owner: loan is PendingApproval — approveLoan required before funding.");
    }

    // Step 11: repayment monitoring.
    const repayment = await callValen(valen.client, "valen_get_repayment", { loanId: loanId.toString() });
    step("step 11/11 repay", `repayment schedule read for loan ${loanId}`, {
      due: repayment["totalRepaymentDueFormatted"],
      recovered: repayment["totalRecoveredFormatted"],
      outstanding: repayment["outstandingFormatted"],
      fullyRepaid: repayment["isFullyRepaid"],
    });

    return {
      valenTools,
      concordiumTools: ccdListed.tools.length,
      identity: { boundOwner, boundStatus, tokenId, agentOwner, agentStatus },
      trustVerified,
      credit: creditResult,
      pool,
      decision,
      prepared,
      broadcast: true,
      txHash: hash,
      loanId: loanId.toString(),
      ownerActions,
    };
  } finally {
    await valen.close();
    await concordium.close();
  }
}

async function fetchTransactionReceiptLogs(hash: string): Promise<ReceiptLogInput[]> {
  const receipt = await publicClient.getTransactionReceipt({ hash: hash as `0x${string}` });
  return receipt.logs.map((log) => ({ topics: [...log.topics], data: log.data }));
}
