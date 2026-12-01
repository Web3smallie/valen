/**
 * Shared pool query. Extracted from routes/pool.ts with one deliberate
 * improvement: reserve availability is explicit. When the ReservePool
 * read fails, the query reports `reserve.available: false` with null
 * balances instead of silently substituting zero. The REST route maps
 * unavailable back to "0"/"0.000000" to preserve its exact response
 * shape; MCP consumers must branch on `available`.
 */
import { contracts } from '../../config/contracts.js';
import { LiquidityPoolAbi } from '../../abis/LiquidityPool.js';
import { ReservePoolAbi } from '../../abis/ReservePool.js';
import { readContract } from '../rpc.js';
import { formatUnits6 } from '../format.js';
import type { QueryOpts } from './types.js';

export interface ReserveState {
  available: boolean;
  balance: string | null;
  balanceFormatted: string | null;
}

export interface PoolStatus {
  idleLedger: string;
  idleLedgerFormatted: string;
  totalDeployed: string;
  totalDeployedFormatted: string;
  activeLoanCount: string;
  reserve: ReserveState;
  totalAssets: string;
  totalAssetsFormatted: string;
  sharePrice: string;
  totalShares: string;
  maxActiveLoans: string;
  initializedLiquidity: boolean;
  address: `0x${string}`;
}

export async function getPoolStatus(opts: QueryOpts = {}): Promise<PoolStatus> {
  const [
    idleLedger,
    totalDeployed,
    totalAssets,
    sharePrice,
    totalShares,
    activeLoanCount,
    maxActiveLoans,
    initializedLiquidity,
  ] = await Promise.all([
    readContract({
      address: contracts.liquidityPool,
      abi: LiquidityPoolAbi,
      functionName: 'idleLedger',
      ...(opts.pin ?? {}),
    }) as Promise<bigint>,
    readContract({
      address: contracts.liquidityPool,
      abi: LiquidityPoolAbi,
      functionName: 'totalDeployed',
      ...(opts.pin ?? {}),
    }) as Promise<bigint>,
    readContract({
      address: contracts.liquidityPool,
      abi: LiquidityPoolAbi,
      functionName: 'totalAssets',
      ...(opts.pin ?? {}),
    }) as Promise<bigint>,
    readContract({
      address: contracts.liquidityPool,
      abi: LiquidityPoolAbi,
      functionName: 'sharePrice',
      ...(opts.pin ?? {}),
    }) as Promise<bigint>,
    readContract({
      address: contracts.liquidityPool,
      abi: LiquidityPoolAbi,
      functionName: 'totalShares',
      ...(opts.pin ?? {}),
    }) as Promise<bigint>,
    readContract({
      address: contracts.liquidityPool,
      abi: LiquidityPoolAbi,
      functionName: 'activeLoanCount',
      ...(opts.pin ?? {}),
    }) as Promise<bigint>,
    readContract({
      address: contracts.liquidityPool,
      abi: LiquidityPoolAbi,
      functionName: 'maxActiveLoans',
      ...(opts.pin ?? {}),
    }) as Promise<bigint>,
    readContract({
      address: contracts.liquidityPool,
      abi: LiquidityPoolAbi,
      functionName: 'initializedLiquidity',
      ...(opts.pin ?? {}),
    }) as Promise<boolean>,
  ]);

  let reserve: ReserveState = { available: false, balance: null, balanceFormatted: null };
  try {
    const reserveBalance = (await readContract({
      address: contracts.reservePool,
      abi: ReservePoolAbi,
      functionName: 'totalContributed',
      ...(opts.pin ?? {}),
    })) as bigint;
    reserve = {
      available: true,
      balance: reserveBalance.toString(),
      balanceFormatted: formatUnits6(reserveBalance),
    };
  } catch {
    // ReservePool not configured or unreadable: report unavailability
    // explicitly instead of substituting a zero balance.
  }

  return {
    idleLedger: idleLedger.toString(),
    idleLedgerFormatted: formatUnits6(idleLedger),
    totalDeployed: totalDeployed.toString(),
    totalDeployedFormatted: formatUnits6(totalDeployed),
    activeLoanCount: activeLoanCount.toString(),
    reserve,
    totalAssets: totalAssets.toString(),
    totalAssetsFormatted: formatUnits6(totalAssets),
    sharePrice: sharePrice.toString(),
    totalShares: totalShares.toString(),
    maxActiveLoans: maxActiveLoans.toString(),
    initializedLiquidity,
    address: contracts.liquidityPool,
  };
}
