/**
 * Proves the MCP server never reads sensitive environment variables:
 * a Proxy over process.env records every read while server code runs.
 * A source scan additionally confines `process.env` to env.ts.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MCP_ENV_ALLOWLIST, getArcRpcUrl } from './env.js';
import { createMcpServer } from './server.js';

const SENSITIVE_RE = /key|secret|private|pass|mnemonic/i;

const originalEnv = process.env;

afterEach(() => {
  process.env = originalEnv;
});

describe('MCP environment hygiene', () => {
  it('reads only allowlisted variables while serving', async () => {
    const seen = new Set<string | symbol>();
    const proxy = new Proxy(originalEnv, {
      get(target, property, receiver) {
        seen.add(property);
        return Reflect.get(target, property, receiver);
      },
    });
    process.env = proxy as NodeJS.ProcessEnv;

    // Exercise env access plus a full server list/call cycle with stubs.
    // (Module imports above run before the proxy is installed, so only
    // runtime reads are observed.)
    expect(typeof getArcRpcUrl()).toBe('string');
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer({
      queries: {
        getAgentByWallet: (async () => ({ ok: true, data: {} })) as never,
        getAgentCredit: (async () => ({ ok: true, data: {} })) as never,
        getLoanDetail: (async () => ({ ok: true, data: { milestones: [] } })) as never,
        getLoanRepayment: (async () => ({ ok: true, data: {} })) as never,
        getPoolStatus: (async () => ({})) as never,
        prepareLoanCalldata: (async () => ({ ok: true, data: {} })) as never,
        getBorrowerTrust: (async () => ({})) as never,
        getAgentCreditCore: (async () => ({ ok: true, data: {} })) as never,
        getAgentOutstanding: (async () => ({})) as never,
        getAgentReservation: (async () => 0n) as never,
        scanAgentLoanTotals: (async () => ({})) as never,
      },
      detectedAbiVersion: 'V3',
      loanRegistryAddress: '0x253B68c7a2D646561387Dc0958A6C176a30a6f8d',
      chainId: 5042002,
      finalizedArcBlock: async () => 1n,
      recipientApproval: async () => ({ approved: true }),
    });
    const client = new Client({ name: 'env-probe', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    await client.listTools();
    await client.callTool({ name: 'valen_pool_status', arguments: {} });
    await client.close();

    const names = [...seen].map(String);
    const sensitive = names.filter((name) => SENSITIVE_RE.test(name));
    expect(sensitive).toEqual([]);
    const allowlisted = new Set<string>([...MCP_ENV_ALLOWLIST]);
    for (const name of names) {
      expect(allowlisted.has(name), `unexpected env read: ${name}`).toBe(true);
    }
  });

  it('confines process.env access to env.ts', () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const offenders: string[] = [];
    const walk = (current: string): void => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
          if (full.endsWith(`${'/'}env.ts`)) {
            continue;
          }
          if (readFileSync(full, 'utf8').includes('process.env')) {
            offenders.push(full);
          }
        }
      }
    };
    walk(dir);
    walk(join(dir, 'tools'));
    expect(offenders).toEqual([]);
  });
});
