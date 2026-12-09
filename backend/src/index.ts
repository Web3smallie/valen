/**
 * Valen Backend — Fastify HTTP server
 *
 * Serves the Valen read-only API and loan preparation endpoints.
 * Does NOT import walletClient or hold any private keys.
 * Does NOT expose deployer-only operations (fund, release, attest) as routes.
 */
import Fastify from "fastify";
import type { Address } from "viem";
import { isListenersEnabled, startLoanEventListeners } from "./listeners/loanEvents.js";
import { agentRoutes }     from "./routes/agents.js";
import { loanRoutes }      from "./routes/loans.js";
import { collateralRoutes }from "./routes/collateral.js";
import { poolRoutes }      from "./routes/pool.js";
import { assetRoutes }     from "./routes/assets.js";
import { recipientRoutes } from "./routes/recipients.js";
import { activityRoutes }  from "./routes/activity.js";
import { prepareRoutes }   from "./routes/prepare.js";
import { verifyRoutes }    from "./routes/verify.js";
import { ValidationError } from "./lib/format.js";
import { registerCors }    from "./lib/cors.js";
import { RpcError }        from "./lib/rpc.js";
import { manifest }        from "./config/contracts.js";
import { publicClient }    from "./chain/publicClient.js";
import { multicall }       from "./lib/rpc.js";
import { validateDeploymentWithRetry, type ValidationRpc } from "./config/validate.js";

const PORT = parseInt(process.env.PORT ?? "3000", 10);
const HOST = process.env.HOST ?? "0.0.0.0";

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? "info" } });

// ── Exact-origin CORS (VALEN_CORS_ORIGINS; disabled when unset) ───────────────────
registerCors(app, process.env.VALEN_CORS_ORIGINS);

// ── Deployment validation (fail-closed) ───────────────────────────────────────
// Proves the manifest describes the chain the RPC serves before accepting
// traffic. Any mismatch or unreachable RPC exits before listening.
try {
  const validationRpc: ValidationRpc = {
    getChainId: () => publicClient.getChainId(),
    getBytecode: (args) => publicClient.getBytecode(args),
    getStorageAt: (args: { address: Address; slot: string }) =>
      publicClient.getStorageAt({
        address: args.address,
        slot: args.slot as `0x${string}`,
      }) as Promise<string>,
    readContract: (args) => publicClient.readContract(args as never) as Promise<unknown>,
    batchRead: async (calls) => {
      const outcomes = await multicall(
        calls.map((entry) => ({ address: entry.address, abi: entry.abi, functionName: entry.functionName }))
      );
      return outcomes.map((outcome) =>
        outcome.status === "success" ? { ok: true as const, value: outcome.result } : { ok: false as const }
      );
    },
  };
  const report = await validateDeploymentWithRetry(validationRpc, manifest, {
    onRetry: (attempt, attempts, error) =>
      app.log.warn(`deployment validation attempt ${attempt}/${attempts} failed; retrying in 10s: ${
        (error instanceof Error ? error.message : String(error)).slice(0, 200)
      }`,),
  });
  app.log.info(
    `deployment "${report.deployment}" verified: ${report.checks} checks on chain ${report.chainId}`
  );
} catch (err: unknown) {
  app.log.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

// ── Global error handler ──────────────────────────────────────────────────────
app.setErrorHandler((error: Error & { statusCode?: number }, _req, reply) => {
  if (error instanceof ValidationError || error.statusCode === 400) {
    return reply.code(400).send({ error: error.message });
  }
  if (error instanceof RpcError) {
    return reply.code(error.statusCode).send({ error: error.message });
  }
  app.log.error(error);
  return reply.code(500).send({ error: "Internal server error" });
});

// ── Health check ──────────────────────────────────────────────────────────────
app.get("/health", async () => ({
  status:  "ok",
  service: "valen-backend",
  time:    new Date().toISOString(),
}));

// ── API routes ────────────────────────────────────────────────────────────────
await app.register(agentRoutes);
await app.register(loanRoutes);
await app.register(collateralRoutes);
await app.register(poolRoutes);
await app.register(assetRoutes);
await app.register(recipientRoutes);
await app.register(activityRoutes);
await app.register(prepareRoutes);
await app.register(verifyRoutes);

// ── Start event listeners (read-only, console.log only for now) ───────────────
// Set VALEN_DISABLE_LISTENERS=1 to skip them (hosted API: pure baseline RPC load).
if (isListenersEnabled()) {
  startLoanEventListeners();
} else {
  app.log.info("event listeners disabled via VALEN_DISABLE_LISTENERS");
}

// ── Graceful shutdown ─────────────────────────────────────────────────────────
const shutdown = async (signal: string) => {
  app.log.info(`Received ${signal}, shutting down…`);
  await app.close();
  process.exit(0);
};
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT",  () => shutdown("SIGINT"));

// ── Listen ────────────────────────────────────────────────────────────────────
await app.listen({ port: PORT, host: HOST });
