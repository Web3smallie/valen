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
import { RpcError, multicall } from '../rpc.js';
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
  // One RPC request for all nine reads (Multicall3): page loads must not
  // fan out into parallel eth_calls against a rate-limited endpoint.
  if (opts.pin !== undefined && !("blockNumber" in opts.pin)) {
    throw new Error("getPoolStatus: blockTag pins are not supported; resolve to a blockNumber first");
  }
  const pin = opts.pin !== undefined ? { blockNumber: opts.pin.blockNumber } : {};
  const outcomes = await multicall(
    [
      'idleLedger',
      'totalDeployed',
      'totalAssets',
      'sharePrice',
      'totalShares',
      'activeLoanCount',
      'maxActiveLoans',
      'initializedLiquidity',
    ].map((functionName) => ({
      address: contracts.liquidityPool,
      abi: LiquidityPoolAbi,
      functionName,
    })),
    pin
  );
  const read = (index: number, name: string): bigint | boolean => {
    const outcome = outcomes[index];
    if (outcome === undefined || outcome.status !== 'success') {
      throw new RpcError(`Pool read failed: ${name}`, 502);
    }
    return outcome.result as bigint | boolean;
  };
  const idleLedger = read(0, 'idleLedger') as bigint;
  const totalDeployed = read(1, 'totalDeployed') as bigint;
  const totalAssets = read(2, 'totalAssets') as bigint;
  const sharePrice = read(3, 'sharePrice') as bigint;
  const totalShares = read(4, 'totalShares') as bigint;
  const activeLoanCount = read(5, 'activeLoanCount') as bigint;
  const maxActiveLoans = read(6, 'maxActiveLoans') as bigint;
  const initializedLiquidity = read(7, 'initializedLiquidity') as boolean;

  // ReservePool lives outside the pool batch: its failure must degrade to
  // explicit unavailability, never fail the whole response.
  let reserve: ReserveState = { available: false, balance: null, balanceFormatted: null };
  try {
    const [reserveOutcome] = await multicall(
      [
        {
          address: contracts.reservePool,
          abi: ReservePoolAbi,
          functionName: 'totalContributed',
        },
      ],
      pin
    );
    if (reserveOutcome !== undefined && reserveOutcome.status === 'success') {
      const reserveBalance = reserveOutcome.result as bigint;
      reserve = {
        available: true,
        balance: reserveBalance.toString(),
        balanceFormatted: formatUnits6(reserveBalance),
      };
    }
    // A failed reserve entry (or missing pool wiring) reports
    // unavailability explicitly instead of substituting a zero balance.
  } catch {
    // Transport-level failure: same explicit unavailability.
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
