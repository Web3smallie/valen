/**
 * GET /agents/:wallet          — agent identity and wallet lookup
 * GET /agents/:agentId/credit  — credit limit and repayment history
 * GET /agents/:agentId/loans   — loan summaries for an agentId (via events + getLoan)
 *
 * Response shapes match frontend AgentResponse, CreditResponse, LoanSummary[].
 * Thin delegates over the shared query layer (lib/queries/credit.ts).
 */
import type { FastifyInstance } from "fastify";
import {
  getAgentByWallet, getAgentIdentity, getAgentCredit, getAgentLoans,
} from "../lib/queries/credit.js";
import { validateAddress, validateUint, parsePageParam } from "../lib/format.js";

export async function agentRoutes(app: FastifyInstance) {

  // ── GET /agents/:wallet ───────────────────────────────────────────────────
  app.get<{ Params: { wallet: string } }>("/agents/:wallet", async (req, reply) => {
    const wallet = validateAddress(req.params.wallet, "wallet");
    const result = await getAgentByWallet(wallet);
    if (!result.ok) return reply.code(result.status).send(result.body);
    return result.data;
  });

  // ── GET /agents/:agentId/identity ─────────────────────────────────────────
  // Shape: IdentityResponse — { agentId, owner, walletCount, erc8004TokenId }
  app.get<{ Params: { agentId: string } }>("/agents/:agentId/identity", async (req, reply) => {
    const agentId = validateUint(req.params.agentId, "agentId");
    const result = await getAgentIdentity(agentId);
    if (!result.ok) return reply.code(result.status).send(result.body);
    return result.data;
  });

  // ── GET /agents/:agentId/credit ───────────────────────────────────────────
  // Shape: CreditResponse — { agentId, limit, limitFormatted, record: { totalBorrowed, totalRepaid, activeLoans, completedLoans, defaultedLoans } }
  app.get<{ Params: { agentId: string } }>("/agents/:agentId/credit", async (req, reply) => {
    const agentId = validateUint(req.params.agentId, "agentId");
    const result = await getAgentCredit(agentId);
    if (!result.ok) return reply.code(result.status).send(result.body);
    return result.data;
  });

  // ── GET /agents/:agentId/loans ────────────────────────────────────────────
  // Returns LoanSummary[]. LoanRequested carries no agentId, so every loan is
  // resolved via getLoan and filtered by its on-chain agentId, then paginated.
  app.get<{ Params: { agentId: string }; Querystring: { page?: string; pageSize?: string } }>(
    "/agents/:agentId/loans",
    async (req) => {
      const agentId  = validateUint(req.params.agentId, "agentId");
      const page     = parsePageParam(req.query.page, 1, Number.MAX_SAFE_INTEGER);
      const pageSize = parsePageParam(req.query.pageSize, 20, 50);
      return getAgentLoans(agentId, page, pageSize);
    }
  );
}
