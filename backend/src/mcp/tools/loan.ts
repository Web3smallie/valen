/**
 * valen_get_loan: full loan detail for one loanId. The nextLoanId
 * existence guard lives in the shared query: unknown loans return a
 * structured not_found, never a zero-valued loan. Chain free text
 * (milestone descriptions) is capped and marked untrusted.
 */
import { z } from 'zod';
import { capUntrustedText } from 'valen-verifier';
import { validateUint } from '../../lib/format.js';
import { type ToolDeps, ToolError } from './types.js';

export const getLoanSchema = z
  .object({ loanId: z.string().regex(/^\d+$/, 'loanId must be a non-negative integer string') })
  .strict();

export type GetLoanArgs = z.infer<typeof getLoanSchema>;

export const GET_LOAN_DESCRIPTION =
  'Read one Valen loan: detail, status, collateral, milestones, and budget. ' +
  'Unknown loan ids return not_found. Read-only.';

export async function handleGetLoan(args: GetLoanArgs, deps: ToolDeps): Promise<Record<string, unknown>> {
  const block = await deps.finalizedArcBlock().catch(() => null);
  if (block === null) {
    throw new ToolError('rpc_unavailable', 'finalized block unavailable; refusing unpinned reads');
  }
  const pin = { blockNumber: block } as const;
  const loanId = validateUint(args.loanId, 'loanId');
  const detail = await deps.queries.getLoanDetail(loanId, { pin });
  if (!detail.ok) {
    throw new ToolError('not_found', String(detail.body['error'] ?? `Loan ${loanId} does not exist`));
  }

  const { milestones, ...rest } = detail.data;
  return {
    ...rest,
    milestones: milestones.map((milestone) => ({
      ...milestone,
      description: capUntrustedText(milestone.description),
    })),
    arcBlockNumber: block.toString(),
    arcBlockTag: 'finalized' as const,
  };
}
