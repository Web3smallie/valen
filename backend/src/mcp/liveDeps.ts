/**
 * Shared production wiring for the MCP entries (stdio + HTTP). Builds
 * the live ToolDeps every server needs: Phase 3 queries, the
 * self-checked ABI version, and pinned chain readers. Entries differ
 * only in transport; tool behavior is identical by construction.
 */
import { readContract } from '../lib/rpc.js';
import { RecipientRegistryAbi } from '../abis/RecipientRegistry.js';
import { contracts } from '../config/contracts.js';
import { getAgentByWallet, getAgentCredit, getAgentCreditCore, getAgentOutstanding, getAgentReservation } from '../lib/queries/credit.js';
import { scanAgentLoanTotals } from '../lib/queries/loanScan.js';
import { getLoanDetail, getLoanRepayment } from '../lib/queries/loans.js';
import { getPoolStatus } from '../lib/queries/pool.js';
import { prepareLoanCalldata } from '../lib/queries/prepareLoan.js';
import { getBorrowerTrust } from '../lib/queries/borrowerTrust.js';
import type { ArcFinalityReader } from './chain.js';
import { EXPECTED_CHAIN_ID, type SelfCheckResult } from './selfCheck.js';
import type { ToolDeps } from './tools/types.js';

export function buildLiveDeps(reader: ArcFinalityReader, checked: SelfCheckResult): ToolDeps {
  return {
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
}
