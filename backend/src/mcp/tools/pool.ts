/**
 * valen_pool_status: liquidity and reserve pool state. Reserve
 * unavailability is explicit (never a silent zero) and the standing
 * loan-0 reconciliation note is always attached.
 */
import { z } from 'zod';
import { type ToolDeps, ToolError } from './types.js';
import { LOAN_ZERO_RECONCILIATION_NOTE } from './repayment.js';

export const poolStatusSchema = z.object({}).strict();

export type PoolStatusArgs = z.infer<typeof poolStatusSchema>;

export const POOL_STATUS_DESCRIPTION =
  'Read Valen pool state: idle ledger, deployed capital, loan counts, share data, and reserve balance. ' +
  'Reserve unavailability is reported explicitly. Read-only.';

export async function handlePoolStatus(_args: PoolStatusArgs, deps: ToolDeps): Promise<Record<string, unknown>> {
  const block = await deps.finalizedArcBlock().catch(() => null);
  if (block === null) {
    throw new ToolError('rpc_unavailable', 'finalized block unavailable; refusing unpinned reads');
  }
  const status = await deps.queries.getPoolStatus({ pin: { blockNumber: block } });
  return {
    idleLedger: status.idleLedger,
    idleLedgerFormatted: status.idleLedgerFormatted,
    totalDeployed: status.totalDeployed,
    totalDeployedFormatted: status.totalDeployedFormatted,
    activeLoanCount: status.activeLoanCount,
    reserveAvailable: status.reserve.available,
    reserveBalance: status.reserve.balance,
    reserveBalanceFormatted: status.reserve.balanceFormatted,
    totalAssets: status.totalAssets,
    totalAssetsFormatted: status.totalAssetsFormatted,
    sharePrice: status.sharePrice,
    totalShares: status.totalShares,
    maxActiveLoans: status.maxActiveLoans,
    initializedLiquidity: status.initializedLiquidity,
    address: status.address,
    notes: [LOAN_ZERO_RECONCILIATION_NOTE],
    arcBlockNumber: block.toString(),
    arcBlockTag: 'finalized' as const,
  };
}
