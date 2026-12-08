/**
 * Production stdio entry: `node dist/mcp/stdioEntry.js` (npm script
 * `mcp:stdio`). Runs the startup self-check against live chain state,
 * wires the Phase 3 query layer, and serves the six tools over stdio.
 * Any startup failure is reported on stderr with exit code 1; stdout
 * carries only MCP protocol messages.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { liveArcFinalityReader, preferIpv4Dns } from './chain.js';
import { runSelfCheck, StartupError } from './selfCheck.js';
import { createMcpServer, log } from './server.js';
import { buildLiveDeps } from './liveDeps.js';

async function main(): Promise<void> {
  preferIpv4Dns();
  const reader = liveArcFinalityReader();
  let checked;
  try {
    checked = await runSelfCheck(reader);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[valen-mcp] startup self-check failed: ${message}`);
    process.exit(1);
  }

  const deps = buildLiveDeps(reader, checked);
  const server = createMcpServer(deps);
  await server.connect(new StdioServerTransport());
  log(`serving 6 tools (ABI ${checked.version}, impl ${checked.implementation}, finalized #${checked.arcFinalizedBlock})`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error && !(error instanceof StartupError) ? `: ${error.message}` : '';
  console.error(`[valen-mcp] fatal${message}`);
  process.exit(1);
});
