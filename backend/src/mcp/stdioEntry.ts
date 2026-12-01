/**
 * Production stdio entry: `node dist/mcp/stdioEntry.js` (npm script
 * `mcp:stdio`). Runs the startup self-check against live chain state,
 * wires the Phase 3 query layer, and serves the six tools over stdio.
 * Any startup failure is reported on stderr with exit code 1; stdout
 * carries only MCP protocol messages.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { readContract } from '../lib/rpc.js';
import { RecipientRegistryAbi } from '../abis/RecipientRegistry.js';
import { contracts } from '../config/contracts.js';
import { getAgentByWallet, getAgentCredit, getAgentCreditCore, getAgentOutstanding, getAgentReservation } from '../lib/queries/credit.js';
import { scanAgentLoanTotals } from '../lib/queries/loanScan.js';
import { getLoanDetail, getLoanRepayment } from '../lib/queries/loans.js';
import { getPoolStatus } from '../lib/queries/pool.js';
import { prepareLoanCalldata } from '../lib/queries/prepareLoan.js';
import { getBorrowerTrust } from '../lib/queries/borrowerTrust.js';
import { liveArcFinalityReader } from './chain.js';
import { runSelfCheck, StartupError, EXPECTED_CHAIN_ID } from './selfCheck.js';
import { createMcpServer, log } from './server.js';
import type { ToolDeps } from './tools/types.js';

async function main(): Promise<void> {
  const reader = liveArcFinalityReader();
  let checked;
  try {
    checked = await runSelfCheck(reader);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[valen-mcp] startup self-check failed: ${message}`);
    process.exit(1);
  }

  const deps: ToolDeps = {
    queries: {
      getAgentByWallet,
      getAgentCredit,
      getAgentCreditCore,
      getAgentOutstanding,
      getAgentReservation,
      scanAgentLoanTotals,
      getLoanDetail,
      getLoanRepayment,
      getPoolStatus,
      prepareLoanCalldata,
      getBorrowerTrust,
    },
    detectedAbiVersion: checked.version,
    loanRegistryAddress: contracts.loanRegistry,
    chainId: EXPECTED_CHAIN_ID,
    finalizedArcBlock: async () => reader.getFinalizedBlockNumber(),
    recipientApproval: async (wallet, pin) => {
      const data = (await readContract({
        address: contracts.recipientRegistry,
        abi: RecipientRegistryAbi,
        functionName: 'recipients',
        ...pin,
        args: [wallet],
      })) as readonly [boolean, `0x${string}`, string];
      return { approved: data[0] };
    },
  };

  const server = createMcpServer(deps);
  await server.connect(new StdioServerTransport());
  log(`serving 6 tools (ABI ${checked.version}, impl ${checked.implementation}, finalized #${checked.arcFinalizedBlock})`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error && !(error instanceof StartupError) ? `: ${error.message}` : '';
  console.error(`[valen-mcp] fatal${message}`);
  process.exit(1);
});
