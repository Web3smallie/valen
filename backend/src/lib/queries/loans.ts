/**
 * Shared loan queries. Extracted verbatim from routes/loans.ts: the same
 * reads, in the same order, with the same guards and fallbacks.
 *
 * - Every loanId read is gated on `loanId < nextLoanId` so a nonexistent
 *   loan is reported 404 and never surfaces as a zero-valued loan.
 * - `getDirectDisbursement` exists only on V4; on the deployed V3 contract
 *   the read reverts and the detail query defaults the flag to false.
 */
import { contracts } from '../../config/contracts.js';
import { LoanRegistryAbi } from '../../abis/LoanRegistry.js';
import { RevenueRouterAbi } from '../../abis/RevenueRouter.js';
import { CollateralVaultAbi } from '../../abis/CollateralVault.js';
import { readContract } from '../rpc.js';
import { fetchAllLoanIds, fetchLoanViews, type LoanViewLite } from '../loanEvents.js';
import { formatUnits6, loanStatusName } from '../format.js';
import { ok, fail, type QueryResult, type QueryOpts } from './types.js';

export interface LoanSummary {
  loanId: string;
  borrower: string;
  agentId: string;
  status: number;
  statusName: string;
  principal: string;
  principalFormatted: string;
}

export function toLoanSummary(loanId: bigint, view: LoanViewLite): LoanSummary {
  return {
    loanId: loanId.toString(),
    borrower: view.borrower,
    agentId: view.agentId.toString(),
    status: view.status,
    statusName: loanStatusName(view.status),
    principal: view.principal.toString(),
    principalFormatted: formatUnits6(view.principal),
  };
}

export async function listLoans(page: number, pageSize: number): Promise<LoanSummary[]> {
  const allIds = await fetchAllLoanIds();
  const start = (page - 1) * pageSize;
  const slice = allIds.slice(start, start + pageSize);
  const withViews = await fetchLoanViews(slice);
  return withViews.map(({ loanId, view }) => toLoanSummary(loanId, view));
}

async function loanExists(loanId: bigint, opts: QueryOpts = {}): Promise<boolean> {
  const nextLoanId = (await readContract({
    address: contracts.loanRegistry,
    abi: LoanRegistryAbi,
    functionName: 'nextLoanId',
    ...(opts.pin ?? {}),
  })) as bigint;
  return loanId < nextLoanId;
}

function loanNotFound(loanId: bigint): QueryResult<never> {
  return fail(404, { error: `Loan ${loanId} does not exist` });
}

export interface LoanMilestone {
  index: number;
  amount: string;
  amountFormatted: string;
  released: boolean;
  description: string;
}

export interface LoanBudgetEntry {
  categoryId: string;
  cap: string;
  capFormatted: string;
}

export interface LoanDetail {
  loanId: string;
  agentId: string;
  borrower: string;
  lender: string;
  creditWallet: string;
  principal: string;
  principalFormatted: string;
  totalRepaymentDue: string;
  totalRepaymentDueFormatted: string;
  repaymentRateBps: string;
  status: number;
  statusName: string;
  directDisbursement: boolean;
  duration: string;
  startTimestamp: string;
  collateralAmount: string;
  collateralAmountFormatted: string;
  collateralAsset: string;
  milestones: LoanMilestone[];
  budget: LoanBudgetEntry[];
}

export async function getLoanDetail(loanId: bigint, opts: QueryOpts = {}): Promise<QueryResult<LoanDetail>> {
  if (!(await loanExists(loanId, opts))) {
    return loanNotFound(loanId);
  }

  const [loan, milestones, budget, collateralAmount, collateralAsset] = await Promise.all([
    readContract({
      address: contracts.loanRegistry,
      abi: LoanRegistryAbi,
      functionName: 'getLoan',
      ...(opts.pin ?? {}),
      args: [loanId],
    }),
    readContract({
      address: contracts.loanRegistry,
      abi: LoanRegistryAbi,
      functionName: 'getMilestones',
      ...(opts.pin ?? {}),
      args: [loanId],
    }),
    readContract({
      address: contracts.loanRegistry,
      abi: LoanRegistryAbi,
      functionName: 'getBudget',
      ...(opts.pin ?? {}),
      args: [loanId],
    }),
    readContract({
      address: contracts.loanRegistry,
      abi: LoanRegistryAbi,
      functionName: 'getCollateralAmount',
      ...(opts.pin ?? {}),
      args: [loanId],
    }) as Promise<bigint>,
    readContract({
      address: contracts.loanRegistry,
      abi: LoanRegistryAbi,
      functionName: 'getCollateralAsset',
      ...(opts.pin ?? {}),
      args: [loanId],
    }) as Promise<string>,
  ]);

  // getDirectDisbursement exists only on V4. The deployed V3 contract lacks
  // the getter, so a failed read means "milestone loan", not an error —
  // default to false instead of failing the whole response.
  let directDisbursement = false;
  try {
    directDisbursement = (await readContract({
      address: contracts.loanRegistry,
      abi: LoanRegistryAbi,
      functionName: 'getDirectDisbursement',
      ...(opts.pin ?? {}),
      args: [loanId],
    })) as boolean;
  } catch {
    directDisbursement = false;
  }

  const l = loan as {
    agentId: bigint;
    borrower: string;
    lender: string;
    creditWallet: string;
    principal: bigint;
    totalRepaymentDue: bigint;
    repaymentRateBps: number;
    status: number;
    createdAt: bigint;
    expiresAt: bigint;
  };

  const duration = l.expiresAt > 0n && l.createdAt > 0n ? (l.expiresAt - l.createdAt).toString() : '0';

  return ok({
    loanId: loanId.toString(),
    agentId: l.agentId.toString(),
    borrower: l.borrower,
    lender: l.lender,
    creditWallet: l.creditWallet,
    principal: l.principal.toString(),
    principalFormatted: formatUnits6(l.principal),
    totalRepaymentDue: l.totalRepaymentDue.toString(),
    totalRepaymentDueFormatted: formatUnits6(l.totalRepaymentDue),
    repaymentRateBps: l.repaymentRateBps.toString(),
    status: l.status,
    statusName: loanStatusName(l.status),
    directDisbursement,
    duration,
    startTimestamp: l.createdAt.toString(),
    collateralAmount: collateralAmount.toString(),
    collateralAmountFormatted: formatUnits6(collateralAmount),
    collateralAsset,
    milestones: (
      milestones as Array<{ amount: bigint; released: boolean; description: string }>
    ).map((m, i) => ({
      index: i,
      amount: m.amount.toString(),
      amountFormatted: formatUnits6(m.amount),
      released: m.released,
      description: m.description,
    })),
    budget: (budget as Array<{ categoryId: string; cap: bigint }>).map((b) => ({
      categoryId: b.categoryId,
      cap: b.cap.toString(),
      capFormatted: formatUnits6(b.cap),
    })),
  });
}

export interface LoanRepayment {
  loanId: string;
  totalRecovered: string;
  totalRecoveredFormatted: string;
  isFullyRepaid: boolean;
  totalRepaymentDue: string;
  totalRepaymentDueFormatted: string;
  outstanding: string;
  outstandingFormatted: string;
}

export async function getLoanRepayment(loanId: bigint, opts: QueryOpts = {}): Promise<QueryResult<LoanRepayment>> {
  if (!(await loanExists(loanId, opts))) {
    return loanNotFound(loanId);
  }

  const [recovered, isFullyRepaid, loanRaw] = await Promise.all([
    readContract({
      address: contracts.revenueRouter,
      abi: RevenueRouterAbi,
      functionName: 'totalRecovered',
      ...(opts.pin ?? {}),
      args: [loanId],
    }) as Promise<bigint>,
    readContract({
      address: contracts.revenueRouter,
      abi: RevenueRouterAbi,
      functionName: 'isFullyRepaid',
      ...(opts.pin ?? {}),
      args: [loanId],
    }) as Promise<boolean>,
    readContract({
      address: contracts.loanRegistry,
      abi: LoanRegistryAbi,
      functionName: 'getLoan',
      ...(opts.pin ?? {}),
      args: [loanId],
    }),
  ]);

  const l = loanRaw as { totalRepaymentDue: bigint };
  const outstanding = l.totalRepaymentDue > recovered ? l.totalRepaymentDue - recovered : 0n;

  return ok({
    loanId: loanId.toString(),
    totalRecovered: recovered.toString(),
    totalRecoveredFormatted: formatUnits6(recovered),
    isFullyRepaid,
    totalRepaymentDue: l.totalRepaymentDue.toString(),
    totalRepaymentDueFormatted: formatUnits6(l.totalRepaymentDue),
    outstanding: outstanding.toString(),
    outstandingFormatted: formatUnits6(outstanding),
  });
}

export interface LoanCollateral {
  loanId: string;
  borrower: string;
  asset: string;
  amount: string;
  amountFormatted: string;
  resolved: boolean;
}

export async function getLoanCollateral(loanId: bigint, opts: QueryOpts = {}): Promise<QueryResult<LoanCollateral>> {
  if (!(await loanExists(loanId, opts))) {
    return loanNotFound(loanId);
  }

  const reservation = (await readContract({
    address: contracts.collateralVault,
    abi: CollateralVaultAbi,
    functionName: 'reservations',
    ...(opts.pin ?? {}),
    args: [loanId],
  })) as readonly [string, string, bigint, boolean];

  const [borrower, asset, amount, resolved] = reservation;

  return ok({
    loanId: loanId.toString(),
    borrower,
    asset,
    amount: amount.toString(),
    amountFormatted: formatUnits6(amount),
    resolved,
  });
}
