/**
 * valen_get_repayment: repayment state for one loanId, with the same
 * existence guard as valen_get_loan. Carries the standing note that
 * pool reconciliation for loan 0 is deferred.
 */
import { z } from 'zod';
import { validateUint } from '../../lib/format.js';
import { type ToolDeps, ToolError } from './types.js';

export const getRepaymentSchema = z
  .object({ loanId: z.string().regex(/^\d+$/, 'loanId must be a non-negative integer string') })
  .strict();

export type GetRepaymentArgs = z.infer<typeof getRepaymentSchema>;

export const GET_REPAYMENT_DESCRIPTION =
  'Read repayment state for one Valen loan: recovered, due, outstanding, and fully-repaid flag. ' +
  'Unknown loan ids return not_found. Read-only.';

/** Standing operational note, backend-authored. */
export const LOAN_ZERO_RECONCILIATION_NOTE = "Pool reconciliation for loan 0 is deferred.";

export async function handleGetRepayment(args: GetRepaymentArgs, deps: ToolDeps): Promise<Record<string, unknown>> {
  const block = await deps.finalizedArcBlock().catch(() => null);
  if (block === null) {
    throw new ToolError('rpc_unavailable', 'finalized block unavailable; refusing unpinned reads');
  }
  const pin = { blockNumber: block } as const;
  const loanId = validateUint(args.loanId, 'loanId');
  const repayment = await deps.queries.getLoanRepayment(loanId, { pin });
  if (!repayment.ok) {
    throw new ToolError('not_found', String(repayment.body['error'] ?? `Loan ${loanId} does not exist`));
  }

  const notes: string[] = [];
  if (loanId === 0n) {
    notes.push(LOAN_ZERO_RECONCILIATION_NOTE);
  }
  return {
    ...repayment.data,
    notes,
    arcBlockNumber: block.toString(),
    arcBlockTag: 'finalized' as const,
  };
}
