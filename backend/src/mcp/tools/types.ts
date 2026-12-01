/**
 * Shared types for the six Valen MCP tool handlers. Every handler is a
 * pure function of (validated args, ToolDeps): production wires the
 * Phase 3 query layer and live readers, tests inject stubs. No tool
 * duplicates query logic, signs, sends, or approves anything.
 */
import type {
  getAgentByWallet as getAgentByWalletFn,
  getAgentCredit as getAgentCreditFn,
  getAgentCreditCore as getAgentCreditCoreFn,
  getAgentOutstanding as getAgentOutstandingFn,
  getAgentReservation as getAgentReservationFn,
} from '../../lib/queries/credit.js';
import type { scanAgentLoanTotals as scanAgentLoanTotalsFn } from '../../lib/queries/loanScan.js';
import type {
  getLoanDetail as getLoanDetailFn,
  getLoanRepayment as getLoanRepaymentFn,
} from '../../lib/queries/loans.js';
import type { getPoolStatus as getPoolStatusFn } from '../../lib/queries/pool.js';
import type { prepareLoanCalldata as prepareLoanCalldataFn } from '../../lib/queries/prepareLoan.js';
import type { getBorrowerTrust as getBorrowerTrustFn } from '../../lib/queries/borrowerTrust.js';
import type { BlockPin } from '../../lib/queries/types.js';
import type { AbiVersion } from '../../config/manifest.js';

export interface RecipientApproval {
  readonly approved: boolean;
}

export interface ToolDeps {
  readonly queries: {
    readonly getAgentByWallet: typeof getAgentByWalletFn;
    readonly getAgentCredit: typeof getAgentCreditFn;
    readonly getAgentCreditCore: typeof getAgentCreditCoreFn;
    readonly getAgentOutstanding: typeof getAgentOutstandingFn;
    readonly getAgentReservation: typeof getAgentReservationFn;
    readonly scanAgentLoanTotals: typeof scanAgentLoanTotalsFn;
    readonly getLoanDetail: typeof getLoanDetailFn;
    readonly getLoanRepayment: typeof getLoanRepaymentFn;
    readonly getPoolStatus: typeof getPoolStatusFn;
    readonly prepareLoanCalldata: typeof prepareLoanCalldataFn;
    readonly getBorrowerTrust: typeof getBorrowerTrustFn;
  };
  /** ABI version confirmed by the startup self-check. Tools never guess. */
  readonly detectedAbiVersion: AbiVersion;
  /** LoanRegistry proxy address, manifest only. Never caller-controlled. */
  readonly loanRegistryAddress: `0x${string}`;
  readonly chainId: number;
  /** Finalized Arc block number, or null when the header read fails. */
  readonly finalizedArcBlock: () => Promise<bigint | null>;
  /** Recipient approval read for prepare-time warnings. */
  readonly recipientApproval: (wallet: `0x${string}`, pin: BlockPin) => Promise<RecipientApproval>;
  /** Loan-totals scan budget in ms for valen_get_credit. Default 20000. */
  readonly scanBudgetMs?: number;
}

/** Domain failure: the tool understood the call but has no data. */
export class ToolError extends Error {
  readonly code: 'not_found' | 'invalid_input' | 'rpc_unavailable' | 'timeout' | 'internal';
  constructor(code: ToolError['code'], message: string) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
  }
}
