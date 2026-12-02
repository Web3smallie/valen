/**
 * valen_get_credit: agent registration + CreditRegistry information for
 * exactly one of agentId | wallet.
 *
 * Default response is direct calls only: credit limit, outstanding
 * balance, available credit, and lifetime counts. Historical totals
 * (borrowed, repaid, active-loan count) require explicit
 * `{ includeHistory: true }` and come from the bounded chunked scan;
 * scan trouble degrades to partial data with notes and never destroys
 * the direct figures.
 */
import { z } from 'zod';
import { formatUnits6, validateAddress, validateUint } from '../../lib/format.js';
import { type ToolDeps, ToolError } from './types.js';

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;

export const getCreditSchema = z
  .object({
    agentId: z.string().regex(/^\d+$/, 'agentId must be a non-negative integer string').optional(),
    wallet: z.string().regex(ADDRESS_RE, 'wallet must be a 0x address').optional(),
    includeHistory: z.boolean().optional(),
  })
  .strict()
  .refine((value) => (value.agentId === undefined) !== (value.wallet === undefined), {
    message: 'exactly one of agentId | wallet is required',
  });

export type GetCreditArgs = z.infer<typeof getCreditSchema>;

export const GET_CREDIT_DESCRIPTION =
  'Read a Valen agent credit position: limit, outstanding, available, and lifetime counts. ' +
  'Pass exactly one of agentId (decimal string) or wallet (0x address). ' +
  'Historical lifetime totals need explicit includeHistory=true. Read-only.';

/** Default scan budget: a slow scan degrades to partial data, never a tool timeout. */
export const DEFAULT_SCAN_BUDGET_MS = 20000;

export async function handleGetCredit(args: GetCreditArgs, deps: ToolDeps): Promise<Record<string, unknown>> {
  const block = await deps.finalizedArcBlock().catch(() => null);
  if (block === null) {
    throw new ToolError('rpc_unavailable', 'finalized block unavailable; refusing unpinned reads');
  }
  const pin = { blockNumber: block } as const;
  const finality = { arcBlockNumber: block.toString(), arcBlockTag: 'finalized' as const };

  let agentId: bigint;
  let lookup: Record<string, unknown> | null = null;
  if (args.wallet !== undefined) {
    const wallet = validateAddress(args.wallet, 'wallet');
    const found = await deps.queries.getAgentByWallet(wallet, { pin });
    if (!found.ok) {
      throw new ToolError('not_found', String(found.body['error'] ?? 'wallet is not registered'));
    }
    agentId = BigInt(found.data.agentId);
    lookup = { ...found.data };
  } else {
    agentId = validateUint(args.agentId as string, 'agentId');
  }

  const core = await deps.queries.getAgentCreditCore(agentId, { pin });
  if (!core.ok) {
    throw new ToolError('not_found', String(core.body['error'] ?? `Agent ${agentId} does not exist`));
  }
  const exposure = await deps.queries.getAgentOutstanding(agentId, { pin });
  const reservedPrincipal = await deps.queries.getAgentReservation(agentId, { pin });

  // Spendable credit follows protocol enforcement exactly:
  // available = max(limit − reservedPrincipal, 0). Reserved principal
  // (the request-time reservation ledger) is distinct from outstanding
  // borrower debt (due − recovered on disbursed open loans); both are
  // reported, never conflated.
  const available = core.data.limit > reservedPrincipal ? core.data.limit - reservedPrincipal : 0n;
  const credit = {
    agentId: agentId.toString(),
    limit: core.data.limit.toString(),
    limitFormatted: formatUnits6(core.data.limit),
    outstanding: exposure.outstanding === null ? null : exposure.outstanding.toString(),
    outstandingFormatted: exposure.outstanding === null ? null : formatUnits6(exposure.outstanding),
    reservedPrincipal: reservedPrincipal.toString(),
    reservedPrincipalFormatted: formatUnits6(reservedPrincipal),
    available: available.toString(),
    availableFormatted: formatUnits6(available),
    record: {
      completedLoans: core.data.loansRepaid.toString(),
      defaultedLoans: core.data.loansDefaulted.toString(),
    },
  };

  const notes: string[] = [];
  if (exposure.note !== null) {
    notes.push(exposure.note);
  }

  if ((args.includeHistory ?? false) !== true) {
    return {
      agentId: agentId.toString(),
      lookup,
      credit,
      history: null,
      partial: exposure.capped,
      notes,
      ...finality,
    };
  }

  // Optional history: bounded scan, budgeted; trouble degrades to
  // partial data while the direct figures above survive untouched.
  const budgeted = await Promise.race([
    deps.queries.scanAgentLoanTotals(agentId, { toBlock: block, pin }),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), deps.scanBudgetMs ?? DEFAULT_SCAN_BUDGET_MS)),
  ]);
  const scan =
    budgeted ??
    ({
      totals: null,
      complete: false,
      notes: ['Loan totals scan exceeded its time budget; core data only.'],
      chunksScanned: 0,
      loansSeen: 0,
    } as const);
  const historyPartial = !scan.complete;
  const totals = historyPartial || scan.totals === null ? null : scan.totals;
  const partial = historyPartial || exposure.capped;
  return {
    agentId: agentId.toString(),
    lookup,
    credit,
    history:
      totals === null
        ? null
        : {
            totalBorrowed: totals.totalBorrowed.toString(),
            totalRepaid: totals.totalRepaid.toString(),
            activeLoans: totals.activeLoans.toString(),
          },
    partial,
    notes: [...notes, ...scan.notes],
    ...finality,
  };
}
