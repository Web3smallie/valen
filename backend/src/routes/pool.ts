/**
 * GET /pool — LiquidityPool state.
 *
 * Response shape matches frontend PoolResponse:
 *   idleLedger, idleLedgerFormatted, totalDeployed, totalDeployedFormatted,
 *   activeLoanCount, reserveBalance, reserveBalanceFormatted
 * Thin delegate over the shared query layer (lib/queries/pool.ts).
 */
import type { FastifyInstance } from "fastify";
import { getPoolStatus } from "../lib/queries/pool.js";

export async function poolRoutes(app: FastifyInstance) {

  app.get("/pool", async () => {
    const q = await getPoolStatus();
    return {
      // Flat fields expected by frontend PoolResponse
      idleLedger:              q.idleLedger,
      idleLedgerFormatted:     q.idleLedgerFormatted,
      totalDeployed:           q.totalDeployed,
      totalDeployedFormatted:  q.totalDeployedFormatted,
      activeLoanCount:         q.activeLoanCount,
      // Back-compat mapping: the query reports reserve availability
      // explicitly, but this REST shape predates that and uses "0".
      reserveBalance:          q.reserve.balance ?? "0",
      reserveBalanceFormatted: q.reserve.balanceFormatted ?? "0.000000",
      // Extended fields for informational use
      totalAssets:             q.totalAssets,
      totalAssetsFormatted:    q.totalAssetsFormatted,
      sharePrice:              q.sharePrice,
      totalShares:             q.totalShares,
      maxActiveLoans:          q.maxActiveLoans,
      initializedLiquidity:    q.initializedLiquidity,
      address:                 q.address,
    };
  });
}
