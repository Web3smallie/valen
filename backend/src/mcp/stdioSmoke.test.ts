/**
 * Spawned stdio smoke test: compiles the backend, boots the TEST-ONLY
 * stub entry over real stdio, and asserts protocol behavior end to
 * end — stdout carries only JSON-RPC, six tools list, one call
 * round-trips. Spawns plain node on dist/ output (the same artifact
 * the `mcp:stdio` script runs).
 */
import { execFileSync, spawn } from 'node:child_process';
import { describe, it, expect } from 'vitest';

interface RpcMessage {
  jsonrpc?: string;
  id?: number | string;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
  method?: string;
}

function readMessages(child: ReturnType<typeof spawn>, want: number, timeoutMs: number): Promise<RpcMessage[]> {
  return new Promise((resolve, reject) => {
    const lines: string[] = [];
    let buffer = '';
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${want} stdout messages`)), timeoutMs);
    if (child.stdout === null || child.stdin === null) {
      clearTimeout(timer);
      reject(new Error('stdio pipes unavailable'));
      return;
    }
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line.length > 0) {
          lines.push(line);
        }
        if (lines.length >= want) {
          clearTimeout(timer);
          try {
            resolve(lines.map((entry) => JSON.parse(entry) as RpcMessage));
          } catch (error) {
            reject(error);
          }
          return;
        }
        index = buffer.indexOf('\n');
      }
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

describe('stdio smoke', () => {
  it(
    'serves six stubbed tools over real stdio with protocol-only stdout',
    async () => {
      execFileSync('npx', ['tsc', '--project', 'tsconfig.json'], { cwd: process.cwd(), stdio: 'pipe' });
      const child = spawn('node', ['dist/mcp/testStdioEntry.js'], {
        cwd: process.cwd(),
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env },
      });
      const stderr: string[] = [];
      child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')));
      try {
        const send = (message: object): void => {
          if (child.stdin === null) {
            throw new Error('stdin pipe unavailable');
          }
          child.stdin.write(`${JSON.stringify(message)}\n`);
        };
        send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '0.0.0' } } });
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'valen_pool_status', arguments: {} } });

        const [initialized, listed, called] = await readMessages(child, 3, 45000);
        expect(initialized?.id).toBe(1);
        expect(initialized?.result).toBeDefined();
        const tools = (listed?.result?.['tools'] ?? []) as Array<{ name: string }>;
        expect(tools.map((tool) => tool.name).sort()).toEqual([
          'valen_check_borrower_trust',
          'valen_get_credit',
          'valen_get_loan',
          'valen_get_repayment',
          'valen_pool_status',
          'valen_prepare_loan',
        ]);
        const content = called?.result?.['content'] as Array<{ type: string; text: string }> | undefined;
        expect(content?.[0]?.type).toBe('text');
        const pool = JSON.parse(content?.[0]?.text ?? '{}') as Record<string, unknown>;
        expect(pool['reserveAvailable']).toBe(false);
        // Every stdout line parsed as JSON-RPC above; stderr stays separate.
        expect(stderr.join('')).toContain('stub server ready');
      } finally {
        child.kill('SIGTERM');
      }
    },
    60000,
  );
});
