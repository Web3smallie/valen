/**
 * GET /loans                      — all loans (paginated via events)
 * GET /loans/:loanId              — full loan detail
 * GET /loans/:loanId/repayment    — repayment state
 * GET /loans/:loanId/collateral   — collateral reservation
 *
 * All response shapes match frontend types in api.ts.
 * Thin delegates over the shared query layer (lib/queries/loans.ts).
 */
import type { FastifyInstance } from "fastify";
import {
  listLoans, getLoanDetail, getLoanRepayment, getLoanCollateral,
} from "../lib/queries/loans.js";
import { validateUint, parsePageParam } from "../lib/format.js";

export async function loanRoutes(app: FastifyInstance) {

  // ── GET /loans ────────────────────────────────────────────────────────────
  // Returns LoanSummary[] — fetches LoanRequested events then getLoan for each
  // item on the page.
  app.get<{ Querystring: { page?: string; pageSize?: string } }>("/loans", async (req) => {
    const page     = parsePageParam(req.query.page, 1, Number.MAX_SAFE_INTEGER);
    const pageSize = parsePageParam(req.query.pageSize, 20, 50);
    return listLoans(page, pageSize);
  });

  // ── GET /loans/:loanId ────────────────────────────────────────────────────
  // Returns LoanDetail — flat shape matching frontend type.
  app.get<{ Params: { loanId: string } }>("/loans/:loanId", async (req, reply) => {
    const loanId = validateUint(req.params.loanId, "loanId");
    const result = await getLoanDetail(loanId);
    if (!result.ok) return reply.code(result.status).send(result.body);
    return result.data;
  });

  // ── GET /loans/:loanId/repayment ──────────────────────────────────────────
  // Returns RepaymentResponse — flat, matches frontend type.
  app.get<{ Params: { loanId: string } }>("/loans/:loanId/repayment", async (req, reply) => {
    const loanId = validateUint(req.params.loanId, "loanId");
    const result = await getLoanRepayment(loanId);
    if (!result.ok) return reply.code(result.status).send(result.body);
    return result.data;
  });

  // ── GET /loans/:loanId/collateral ─────────────────────────────────────────
  // Returns CollateralResponse — flat, matches frontend type.
  app.get<{ Params: { loanId: string } }>("/loans/:loanId/collateral", async (req, reply) => {
    const loanId = validateUint(req.params.loanId, "loanId");
    const result = await getLoanCollateral(loanId);
    if (!result.ok) return reply.code(result.status).send(result.body);
    return result.data;
  });
}
