/**
 * Valen backend API client.
 * BASE defaults to the Vite dev-server proxy (/api → localhost:3000);
 * override with VITE_API_BASE (e.g. a deployed backend origin) — see .env.example.
 */

import type { VerifyResponse } from './verify'

const BASE = import.meta.env.VITE_API_BASE ?? '/api'

/**
 * Response cache + in-flight deduplication. The backend serves live chain
 * data, so entries live only CACHE_TTL_MS; within that window, remounts
 * (navigation, React StrictMode double-invoke) reuse instead of refetching,
 * and concurrent identical requests share one promise. Every entry still
 * resolves through to live data — nothing is served stale past the TTL.
 * Manual refresh bumps the generation via invalidateApiCache(), which
 * retires all entries so the next fetch is always fresh.
 */
const CACHE_TTL_MS = 15000
const CACHE_MAX_ENTRIES = 100

let generation = 0
const cache = new Map<string, { at: number; data: unknown }>()
const inflight = new Map<string, Promise<unknown>>()

/** Retire all cached entries; the next fetch of every path goes to network. */
export function invalidateApiCache(): void {
  generation += 1
}

async function fetchOnce<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`)
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try { msg = (await res.json()).error ?? msg } catch { /* noop */ }
    throw new Error(msg)
  }
  return res.json() as Promise<T>
}

async function get<T>(path: string): Promise<T> {
  const key = `${generation}:${path}`
  const hit = cache.get(key)
  if (hit !== undefined && Date.now() - hit.at < CACHE_TTL_MS) {
    return hit.data as T
  }
  const ongoing = inflight.get(key)
  if (ongoing !== undefined) {
    return ongoing as Promise<T>
  }
  const task = fetchOnce<T>(path).then(
    (data) => {
      if (cache.size >= CACHE_MAX_ENTRIES) cache.clear()
      cache.set(key, { at: Date.now(), data })
      inflight.delete(key)
      return data
    },
    (error: unknown) => {
      inflight.delete(key)
      throw error
    },
  )
  inflight.set(key, task)
  return task
}

/** POST without caching (verification runs live on every call). Errors carry HTTP status. */
async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    let msg = `HTTP ${res.status}`
    try { msg = (await res.json()).error ?? msg } catch { /* noop */ }
    const error = new Error(msg) as Error & { status?: number }
    error.status = res.status
    throw error
  }
  return res.json() as Promise<T>
}

// ── Response types ──────────────────────────────────────────────────────────

export interface HealthResponse {
  status: string
  service: string
  time: string
}

export interface AgentResponse {
  wallet: string
  agentId: string
  isRegistered: boolean
}

export interface IdentityResponse {
  agentId: string
  owner: string
  walletCount: string
  erc8004TokenId: string
}

export interface CreditResponse {
  agentId: string
  limit: string
  limitFormatted: string
  record: {
    totalBorrowed: string
    totalRepaid: string
    activeLoans: string
    completedLoans: string
    defaultedLoans: string
  }
}

export interface LoanSummary {
  loanId: string
  borrower: string
  agentId: string
  status: number
  statusName: string
  principal: string
  principalFormatted: string
}

export interface LoanDetail {
  loanId: string
  borrower: string
  lender: string
  creditWallet: string
  agentId: string
  principal: string
  principalFormatted: string
  totalRepaymentDue: string
  totalRepaymentDueFormatted: string
  repaymentRateBps: string
  status: number
  statusName: string
  /** True when the loan disburses in full at funding (V4+); absent/false = milestone-based. */
  directDisbursement?: boolean
  duration: string
  startTimestamp: string
  collateralAmount: string
  collateralAmountFormatted: string
  collateralAsset: string
}

export interface RepaymentResponse {
  loanId: string
  totalRecovered: string
  totalRecoveredFormatted: string
  isFullyRepaid: boolean
  totalRepaymentDue: string
  totalRepaymentDueFormatted: string
  outstanding: string
  outstandingFormatted: string
}

export interface CollateralResponse {
  loanId: string
  borrower: string
  asset: string
  amount: string
  amountFormatted: string
  resolved: boolean
}

export interface PoolResponse {
  idleLedger: string
  idleLedgerFormatted: string
  totalDeployed: string
  totalDeployedFormatted: string
  activeLoanCount: string
  reserveBalance: string
  reserveBalanceFormatted: string
}

export interface AssetsResponse {
  usdc: { address: string; decimals: number; price: string; enabled: boolean }
  eurc: { address: string; decimals: number; price: string; priceFormatted: string; enabled: boolean }
}

// ── API methods ─────────────────────────────────────────────────────────────

export const api = {
  health: () => get<HealthResponse>('/health'),
  agent: (wallet: string) => get<AgentResponse>(`/agents/${wallet}`),
  agentIdentity: (agentId: string) => get<IdentityResponse>(`/agents/${agentId}/identity`),
  credit: (agentId: string) => get<CreditResponse>(`/agents/${agentId}/credit`),
  agentLoans: (agentId: string) => get<LoanSummary[]>(`/agents/${agentId}/loans`),
  loans: () => get<LoanSummary[]>('/loans'),
  loan: (loanId: string) => get<LoanDetail>(`/loans/${loanId}`),
  loanRepayment: (loanId: string) => get<RepaymentResponse>(`/loans/${loanId}/repayment`),
  loanCollateral: (loanId: string) => get<CollateralResponse>(`/loans/${loanId}/collateral`),
  pool: () => get<PoolResponse>('/pool'),
  assets: () => get<AssetsResponse>('/assets'),
  verifyBorrower: (wallet: string, publicKey: string) =>
    post<VerifyResponse>('/verify/borrower', { wallet, publicKey }),
}
