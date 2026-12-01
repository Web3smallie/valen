/**
 * POST /loans/prepare
 *
 * Validates a LoanProposal and returns the ABI-encoded calldata the agent must
 * sign and broadcast itself. The backend NEVER signs or broadcasts.
 *
 * ABI versioning
 * ──────────────
 * V3 (deployed): 15-field LoanProposal, selector matching the V3
 *   implementation currently on Arc Testnet proxy
 *   0x253B68c7a2D646561387Dc0958A6C176a30a6f8d.
 *   directDisbursement is NOT a valid field and is rejected if supplied.
 *
 * V4 (pending upgrade): 16-field LoanProposal, adds directDisbursement
 *   as the final bool.
 *
 * Target comes from the deployment manifest (abiVersion) — the single
 * source of truth. Flip it to "V4" only AFTER the V4 upgrade is confirmed
 * on-chain — see docs/v4-upgrade-runbook.md. The optional route option
 * exists for tests only; production always uses the manifest value.
 *
 * Thin delegate over the shared query layer (lib/queries/prepareLoan.ts).
 */
import type { FastifyInstance } from "fastify";
import { ABI_VERSION } from "../config/contracts.js";
import type { AbiVersion } from "../config/manifest.js";
import { prepareLoanCalldata, type ProposalBody } from "../lib/queries/prepareLoan.js";

export async function prepareRoutes(
  app: FastifyInstance,
  opts?: { abiVersion?: AbiVersion }
) {
  // Production always uses the manifest value; the option exists so tests
  // can exercise both encodings without environment overrides.
  const abiVersion = opts?.abiVersion ?? ABI_VERSION;

  app.post<{ Body: ProposalBody }>("/loans/prepare", async (req, reply) => {
    const result = await prepareLoanCalldata((req.body ?? {}) as ProposalBody, abiVersion);
    if (!result.ok) return reply.code(result.status).send(result.body);
    return result.data;
  });
}
