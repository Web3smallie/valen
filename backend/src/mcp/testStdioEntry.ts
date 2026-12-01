/**
 * TEST-ONLY stdio entry. Serves the six tools with canned stub data over
 * stdio for the spawn smoke test. Never used in production; performs no
 * network reads.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createMcpServer } from './server.js';
import type { ToolDeps } from './tools/types.js';

const STUB_CREDIT = {
  agentId: '1',
  limit: '50000000',
  limitFormatted: '50.000000',
  record: { totalBorrowed: '0', totalRepaid: '0', activeLoans: '0', completedLoans: '0', defaultedLoans: '0' },
};

const STUB_LOAN = {
  loanId: '0',
  agentId: '1',
  borrower: '0x0000000000000000000000000000000000000001',
  lender: '0x0000000000000000000000000000000000000002',
  creditWallet: '0x0000000000000000000000000000000000000003',
  principal: '10000000',
  principalFormatted: '10.000000',
  totalRepaymentDue: '11000000',
  totalRepaymentDueFormatted: '11.000000',
  repaymentRateBps: '1000',
  status: 4,
  statusName: 'Active',
  directDisbursement: false,
  duration: '86400',
  startTimestamp: '1000',
  collateralAmount: '0',
  collateralAmountFormatted: '0.000000',
  collateralAsset: '0x0000000000000000000000000000000000000000',
  milestones: [{ index: 0, amount: '10000000', amountFormatted: '10.000000', released: false, description: 'stub' }],
  budget: [],
};

const STUB_REPAYMENT = {
  loanId: '0',
  totalRecovered: '0',
  totalRecoveredFormatted: '0.000000',
  isFullyRepaid: false,
  totalRepaymentDue: '11000000',
  totalRepaymentDueFormatted: '11.000000',
  outstanding: '11000000',
  outstandingFormatted: '11.000000',
};

const STUB_POOL = {
  idleLedger: '1',
  idleLedgerFormatted: '0.000001',
  totalDeployed: '0',
  totalDeployedFormatted: '0.000000',
  activeLoanCount: '0',
  reserve: { available: false, balance: null, balanceFormatted: null },
  totalAssets: '1',
  totalAssetsFormatted: '0.000001',
  sharePrice: '1000000',
  totalShares: '1',
  maxActiveLoans: '10',
  initializedLiquidity: true,
  address: '0x0000000000000000000000000000000000000004',
};

const STUB_PREPARED = {
  to: '0x253B68c7a2D646561387Dc0958A6C176a30a6f8d',
  calldata: '0xb5fd236d00',
  value: '0',
  abiVersion: 'V3-deployed',
  note: 'stub',
};

const STUB_TRUST = {
  verifiedBorrower: false,
  identity: { verdict: 'FAIL', checks: [] },
  valenAgent: { verdict: 'FAIL', agentId: null, checks: [] },
  recipientApproval: { approved: null, label: null, categoryHex: null, checks: [] },
  operatorAccount: null,
  tokenId: null,
  cardHash: null,
  concordiumBlock: null,
  arcBlock: null,
  limits: [],
  concordiumCrossCheck: null,
  nextSteps: ['stub'],
};

function stubQueries(): ToolDeps['queries'] {
  return {
    getAgentByWallet: (async () => ({ ok: true, data: { wallet: '0x0', agentId: '1', isRegistered: true } })) as never,
    getAgentCredit: (async () => ({ ok: true, data: STUB_CREDIT })) as never,
    getLoanDetail: (async () => ({ ok: true, data: STUB_LOAN })) as never,
    getLoanRepayment: (async () => ({ ok: true, data: STUB_REPAYMENT })) as never,
    getPoolStatus: (async () => STUB_POOL) as never,
    prepareLoanCalldata: (async () => ({ ok: true, data: STUB_PREPARED })) as never,
    getBorrowerTrust: (async () => STUB_TRUST) as never,
    getAgentCreditCore: (async () => ({ ok: true, data: { limit: 1n, loansRepaid: 0n, loansDefaulted: 0n } })) as never,
    getAgentOutstanding: (async () => ({ outstanding: 0n, openLoans: 0, capped: false, note: null })) as never,
    getAgentReservation: (async () => 0n) as never,
    scanAgentLoanTotals: (async () => ({
      totals: { totalBorrowed: 0n, totalRepaid: 0n, activeLoans: 0 },
      complete: true,
      notes: [],
      chunksScanned: 0,
      loansSeen: 0,
    })) as never,
  };
}

async function main(): Promise<void> {
  const deps: ToolDeps = {
    queries: stubQueries(),
    detectedAbiVersion: 'V3',
    loanRegistryAddress: '0x253B68c7a2D646561387Dc0958A6C176a30a6f8d',
    chainId: 5042002,
    finalizedArcBlock: async () => 1n,
    recipientApproval: async () => ({ approved: true }),
  };
  const server = createMcpServer(deps);
  await server.connect(new StdioServerTransport());
  console.error('[valen-mcp-test] stub server ready');
}

main().catch((error: unknown) => {
  console.error(`[valen-mcp-test] fatal: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
