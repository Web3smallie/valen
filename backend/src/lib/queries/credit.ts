/**
 * Shared credit/agent queries. Extracted verbatim from routes/agents.ts:
 * the same reads, in the same order, with the same guards.
 *
 * CreditRegistry is keyed by agentId (uint256), never by wallet address.
 */
import { contracts } from '../../config/contracts.js';
import { AgentRegistryAbi } from '../../abis/AgentRegistry.js';
import { CreditRegistryAbi } from '../../abis/CreditRegistry.js';
import { LoanRegistryAbi } from '../../abis/LoanRegistry.js';
import { RevenueRouterAbi } from '../../abis/RevenueRouter.js';
import { RpcError, multicall, readContract } from '../rpc.js';
import type { LoanViewLite } from '../loanEvents.js';
import { fetchAllLoanIds, fetchLoanViews, fetchAgentLoanStats } from '../loanEvents.js';
import { formatUnits6 } from '../format.js';
import { ok, fail, type QueryResult, type QueryOpts } from './types.js';
import { toLoanSummary, type LoanSummary } from './loans.js';
import { isDisbursedStatus } from './loanScan.js';

const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';

export interface AgentLookup {
  wallet: `0x${string}`;
  agentId: string;
  isRegistered: true;
}

export async function getAgentByWallet(
  wallet: `0x${string}`,
  opts: QueryOpts = {},
): Promise<QueryResult<AgentLookup>> {
  const agentId = (await readContract({
    address: contracts.agentRegistry,
    abi: AgentRegistryAbi,
    functionName: 'walletToAgent',
    ...(opts.pin ?? {}),
    args: [wallet],
  })) as bigint;

  if (agentId === 0n) {
    return fail(404, { error: 'Wallet is not registered as a Valen agent' });
  }

  return ok({
    wallet,
    agentId: agentId.toString(),
    isRegistered: true,
  });
}

export interface AgentIdentity {
  agentId: string;
  owner: string;
  walletCount: string;
  erc8004TokenId: string;
}

export async function getAgentIdentity(agentId: bigint, opts: QueryOpts = {}): Promise<QueryResult<AgentIdentity>> {
  const owner = (await readContract({
    address: contracts.agentRegistry,
    abi: AgentRegistryAbi,
    functionName: 'agentOwner',
    ...(opts.pin ?? {}),
    args: [agentId],
  })) as string;

  if (!owner || owner === ZERO_ADDRESS) {
    return fail(404, { error: `Agent ${agentId} does not exist` });
  }

  const [walletCount, erc8004Ref] = await Promise.all([
    readContract({
      address: contracts.agentRegistry,
      abi: AgentRegistryAbi,
      functionName: 'walletCount',
      ...(opts.pin ?? {}),
      args: [agentId],
    }) as Promise<bigint>,
    readContract({
      address: contracts.agentRegistry,
      abi: AgentRegistryAbi,
      functionName: 'erc8004Ref',
      ...(opts.pin ?? {}),
      args: [agentId],
    }) as Promise<bigint>,
  ]);

  return ok({
    agentId: agentId.toString(),
    owner,
    walletCount: walletCount.toString(),
    erc8004TokenId: erc8004Ref.toString(),
  });
}

export interface AgentCredit {
  agentId: string;
  limit: string;
  limitFormatted: string;
  record: {
    totalBorrowed: string;
    totalRepaid: string;
    activeLoans: string;
    completedLoans: string;
    defaultedLoans: string;
  };
}

export interface AgentCreditCore {
  limit: bigint;
  loansRepaid: bigint;
  loansDefaulted: bigint;
}

/**
 * Direct-call credit core: agent existence + CreditRegistry limit and
 * lifetime counts. No event scan. MCP callers combine this with the
 * chunked totals scan; failures there degrade to partial data.
 */
export async function getAgentCreditCore(
  agentId: bigint,
  opts: QueryOpts = {},
): Promise<QueryResult<AgentCreditCore>> {
  if (opts.pin !== undefined && !('blockNumber' in opts.pin)) {
    throw new Error('getAgentCreditCore: blockTag pins are not supported; resolve to a blockNumber first');
  }
  const pin = opts.pin !== undefined ? { blockNumber: opts.pin.blockNumber } : {};
  // One RPC request for all three reads (Multicall3) instead of three
  // parallel eth_calls against a rate-limited endpoint.
  const [ownerOutcome, limitOutcome, creditsOutcome] = await multicall(
    [
      { address: contracts.agentRegistry, abi: AgentRegistryAbi, functionName: 'agentOwner', args: [agentId] },
      { address: contracts.creditRegistry, abi: CreditRegistryAbi, functionName: 'getLimit', args: [agentId] },
      { address: contracts.creditRegistry, abi: CreditRegistryAbi, functionName: 'credits', args: [agentId] },
    ],
    pin
  );
  if (ownerOutcome === undefined || ownerOutcome.status !== 'success') {
    throw new RpcError('Agent read failed: agentOwner', 502);
  }
  const owner = ownerOutcome.result as string;

  if (!owner || owner === ZERO_ADDRESS) {
    return fail(404, { error: `Agent ${agentId} does not exist` });
  }

  // CreditRegistry is keyed by agentId (uint256), not by wallet address.
  if (limitOutcome === undefined || limitOutcome.status !== 'success') {
    throw new RpcError('Agent read failed: getLimit', 502);
  }
  if (creditsOutcome === undefined || creditsOutcome.status !== 'success') {
    throw new RpcError('Agent read failed: credits', 502);
  }
  const limit = limitOutcome.result as bigint;
  const credits = creditsOutcome.result as readonly [bigint, bigint, bigint, boolean, bigint, bigint];

  // credits returns AgentCredit: (currentLimit, loansRepaid, loansDefaulted,
  // exists, activityLimit, activityAttested).
  const [, loansRepaid, loansDefaulted] = credits;
  return ok({ limit, loansRepaid, loansDefaulted });
}

/**
 * Principal currently reserved against this agent's credit line
 * (LoanRegistry.outstandingPrincipal public mapping). The protocol
 * enforces available = limit − reserved (clamped at zero) at request
 * time, so spendable credit must subtract this figure — it is distinct
 * from outstanding borrower debt (due − recovered on open loans).
 */
export async function getAgentReservation(agentId: bigint, opts: QueryOpts = {}): Promise<bigint> {
  return (await readContract({
    address: contracts.loanRegistry,
    abi: LoanRegistryAbi,
    functionName: 'outstandingPrincipal',
    ...(opts.pin ?? {}),
    args: [agentId],
  })) as bigint;
}

export async function getAgentCredit(agentId: bigint): Promise<QueryResult<AgentCredit>> {
  const core = await getAgentCreditCore(agentId);
  if (!core.ok) {
    return core;
  }
  const { limit, loansRepaid, loansDefaulted } = core.data;

  // Amounts and open-loan counts are derived from the agent's on-chain loans
  // (CreditRegistry tracks counts, not amounts).
  const stats = await fetchAgentLoanStats(agentId);

  return ok({
    agentId: agentId.toString(),
    limit: limit.toString(),
    limitFormatted: formatUnits6(limit),
    record: {
      totalBorrowed: stats.totalBorrowed.toString(),
      totalRepaid: stats.totalRepaid.toString(),
      activeLoans: stats.activeLoans.toString(),
      completedLoans: loansRepaid.toString(),
      defaultedLoans: loansDefaulted.toString(),
    },
  });
}

/**
 * Upper bound on direct per-loan reads for exposure computation.
 * Hitting it reports a capped (null) outstanding figure with a note,
 * never a silently partial sum.
 */
export const MAX_CREDIT_ENUMERATION = 200;

export interface AgentExposure {
  /** Open-loan exposure Σ max(due − recovered, 0); null when capped. */
  readonly outstanding: bigint | null;
  readonly openLoans: number;
  readonly capped: boolean;
  readonly note: string | null;
}

/**
 * Current open-loan exposure by direct calls only: nextLoanId bounds
 * a getLoan enumeration (no event scan), open loans for this agent
 * contribute due − recovered. All reads carry the caller's pin.
 */
export async function getAgentOutstanding(agentId: bigint, opts: QueryOpts = {}): Promise<AgentExposure> {
  const nextLoanId = (await readContract({
    address: contracts.loanRegistry,
    abi: LoanRegistryAbi,
    functionName: 'nextLoanId',
    ...(opts.pin ?? {}),
  })) as bigint;
  if (nextLoanId === 0n) {
    return { outstanding: 0n, openLoans: 0, capped: false, note: null };
  }
  if (nextLoanId > BigInt(MAX_CREDIT_ENUMERATION)) {
    return {
      outstanding: null,
      openLoans: 0,
      capped: true,
      note: `Loan enumeration capped at ${MAX_CREDIT_ENUMERATION} of ${nextLoanId} loans; outstanding unavailable.`,
    };
  }
  const ids = Array.from({ length: Number(nextLoanId) }, (_, index) => BigInt(index));
  const views = (await Promise.all(
    ids.map((loanId) =>
      readContract({
        address: contracts.loanRegistry,
        abi: LoanRegistryAbi,
        functionName: 'getLoan',
        ...(opts.pin ?? {}),
        args: [loanId],
      }),
    ),
  )) as LoanViewLite[];
  const open: Array<{ loanId: bigint; due: bigint }> = [];
  views.forEach((view, index) => {
    if (view.agentId === agentId && isDisbursedStatus(view.status)) {
      open.push({
        loanId: ids[index] as bigint,
        due: (view as unknown as { totalRepaymentDue: bigint }).totalRepaymentDue,
      });
    }
  });
  if (open.length === 0) {
    return { outstanding: 0n, openLoans: 0, capped: false, note: null };
  }
  const states = await Promise.all(
    open.map(async ({ loanId, due }) => {
      const recovered = (await readContract({
        address: contracts.revenueRouter,
        abi: RevenueRouterAbi,
        functionName: 'totalRecovered',
        ...(opts.pin ?? {}),
        args: [loanId],
      })) as bigint;
      return { due, recovered };
    }),
  );
  const outstanding = states.reduce(
    (acc, state) => acc + (state.due > state.recovered ? state.due - state.recovered : 0n),
    0n,
  );
  return { outstanding, openLoans: open.length, capped: false, note: null };
}

export async function getAgentLoans(agentId: bigint, page: number, pageSize: number): Promise<LoanSummary[]> {
  const ids = await fetchAllLoanIds();
  const withViews = await fetchLoanViews(ids);
  const mine = withViews.filter(({ view }) => view.agentId === agentId);

  const start = (page - 1) * pageSize;
  const slice = mine.slice(start, start + pageSize);

  return slice.map(({ loanId, view }) => toLoanSummary(loanId, view));
}
