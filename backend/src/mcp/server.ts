/**
 * Valen MCP server factory. Builds a low-level MCP Server with exactly
 * six tools; all chain reads flow through injected ToolDeps (Phase 3
 * queries in production, stubs in tests).
 *
 * Protocol rules:
 * - tools/list advertises static JSON Schemas with additionalProperties
 *   false, derived from the same strict zod schemas used at runtime.
 * - Unknown tools are protocol errors; bad inputs are protocol errors;
 *   domain failures (not_found, RPC outages, timeouts) are structured
 *   isError results, never stack traces.
 * - Every tool call races a per-call time budget.
 * - stdout carries ONLY protocol messages (the transport owns it).
 *   Operational logs go to stderr via log().
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { GET_CREDIT_DESCRIPTION, getCreditSchema, handleGetCredit } from './tools/credit.js';
import { GET_LOAN_DESCRIPTION, getLoanSchema, handleGetLoan } from './tools/loan.js';
import { GET_REPAYMENT_DESCRIPTION, getRepaymentSchema, handleGetRepayment } from './tools/repayment.js';
import { POOL_STATUS_DESCRIPTION, poolStatusSchema, handlePoolStatus } from './tools/pool.js';
import { PREPARE_LOAN_DESCRIPTION, prepareLoanSchema, handlePrepareLoan } from './tools/prepare.js';
import {
  CHECK_BORROWER_TRUST_DESCRIPTION,
  checkBorrowerTrustSchema,
  handleCheckBorrowerTrust,
} from './tools/trust.js';
import { ToolError, type ToolDeps } from './tools/types.js';

/**
 * Per-tool-call time budget in ms. Sized so the bounded loan-totals
 * scan (20 s) plus core reads fit inside it on testnet RPC latency.
 */
export const TOOL_TIMEOUT_MS = 25000;

export function log(message: string): void {
  console.error(`[valen-mcp] ${message}`);
}

interface ToolDef {
  readonly name: string;
  readonly description: string;
  readonly schema: z.ZodTypeAny;
  readonly handler: (args: unknown, deps: ToolDeps) => Promise<Record<string, unknown>>;
}

const TOOLS: readonly ToolDef[] = [
  { name: 'valen_get_credit', description: GET_CREDIT_DESCRIPTION, schema: getCreditSchema, handler: handleGetCredit as ToolDef['handler'] },
  { name: 'valen_get_loan', description: GET_LOAN_DESCRIPTION, schema: getLoanSchema, handler: handleGetLoan as ToolDef['handler'] },
  { name: 'valen_get_repayment', description: GET_REPAYMENT_DESCRIPTION, schema: getRepaymentSchema, handler: handleGetRepayment as ToolDef['handler'] },
  { name: 'valen_pool_status', description: POOL_STATUS_DESCRIPTION, schema: poolStatusSchema, handler: handlePoolStatus as ToolDef['handler'] },
  { name: 'valen_prepare_loan', description: PREPARE_LOAN_DESCRIPTION, schema: prepareLoanSchema, handler: handlePrepareLoan as ToolDef['handler'] },
  { name: 'valen_check_borrower_trust', description: CHECK_BORROWER_TRUST_DESCRIPTION, schema: checkBorrowerTrustSchema, handler: handleCheckBorrowerTrust as ToolDef['handler'] },
];

export function toolInputJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  return { ...json, additionalProperties: false };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ToolError('timeout', `tool call exceeded ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
    }
  });
}

function errorResult(code: string, message: string): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify({ error: { code, message } }) }],
    isError: true,
  };
}

export interface ServerOptions {
  readonly toolTimeoutMs?: number;
}

export function createMcpServer(deps: ToolDeps, options: ServerOptions = {}): Server {
  const timeoutMs = options.toolTimeoutMs ?? TOOL_TIMEOUT_MS;
  const server = new Server({ name: 'valen-mcp', version: '0.1.0' }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: toolInputJsonSchema(tool.schema),
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = TOOLS.find((candidate) => candidate.name === request.params.name);
    if (tool === undefined) {
      throw new McpError(ErrorCode.MethodNotFound, `unknown tool: ${String(request.params.name).slice(0, 100)}`);
    }
    const parsed = tool.schema.safeParse(request.params.arguments ?? {});
    if (!parsed.success) {
      throw new McpError(ErrorCode.InvalidParams, `invalid input for ${tool.name}: ${parsed.error.message.slice(0, 500)}`);
    }
    try {
      const data = await withTimeout(Promise.resolve().then(() => tool.handler(parsed.data, deps)), timeoutMs);
      return { content: [{ type: 'text', text: JSON.stringify(data) }] };
    } catch (error) {
      if (error instanceof ToolError) {
        return errorResult(error.code, error.message);
      }
      const firstLine = (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? 'unknown error';
      log(`tool ${tool.name} failed: ${firstLine.slice(0, 300)}`);
      return errorResult('rpc_unavailable', `tool ${tool.name} failed: ${firstLine.slice(0, 300)}`);
    }
  });

  return server;
}
