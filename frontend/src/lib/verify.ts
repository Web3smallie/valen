/**
 * Borrower verification console helpers: fixtures, verdict mapping, and
 * input checks. All verdicts derive from the live /verify/borrower
 * response — nothing here hardcodes a successful result.
 */

export const ARC_EXPLORER = 'https://explorer.testnet.arc.io'

/** The registered testnet borrower (Agent 1). Public on-chain identity. */
export const REGISTERED_BORROWER = {
  wallet: '0x786d491Fb520F3D9D9c7e62156C879fe52d6921E',
  publicKey:
    '040cc033e6dbe939d0ae9d70c14c288d74a07055ed80f19d2d1cf2c5993c5fec04abba511215a06001bd9e9686fc2c8d09b15e4540f2cce34b2ed3a8e0e633e065',
}

/**
 * Deterministic negative-test fixture: a valid on-curve keypair whose
 * wallet has never registered (walletToAgent == 0, confirmed on-chain).
 * Test vector only — holds no funds, signs nothing, registers nothing.
 */
export const UNREGISTERED_FIXTURE = {
  wallet: '0x2B5AD5c4795c026514f8317c7a215E218DcCD6cF',
  publicKey:
    '0x04c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee51ae168fea63dc339a3c58419466ceaeef7f632653266d0e1236431a950cfe52a',
}

export type CheckVerdict = 'PASS' | 'FAIL' | 'INCONCLUSIVE'

export interface VerifyEvidenceRow {
  check: string
  source: string
  endpoint: string
  block: string
  raw: string
  derived: string
  verdict: CheckVerdict
}

export interface VerifyCheck {
  name: string
  verdict: CheckVerdict
  rows: VerifyEvidenceRow[]
  notes: string[]
}

export interface VerifyCrossCheck {
  status: 'compared' | 'partial' | 'unavailable' | 'pending'
  agreement: boolean
  pendingNotice: string | null
  lagWarning: string
  fromCache: boolean
}

export interface VerifyResponse {
  input: { wallet: string; publicKey: string }
  verifiedBorrower: boolean
  identity: { verdict: CheckVerdict; checks: VerifyCheck[] }
  valenAgent: { verdict: CheckVerdict; agentId: string | null; checks: VerifyCheck[] }
  recipientApproval: {
    approved: boolean | null
    label: unknown
    categoryHex: string | null
    checks: VerifyCheck[]
  }
  operatorAccount: string | null
  tokenId: string | null
  cardHash: string | null
  concordiumBlock: string | null
  arcBlock: string | null
  limits: string[]
  concordiumCrossCheck: VerifyCrossCheck | null
  nextSteps: string[]
  summary: string
}

export interface VerifyTableRow {
  id: string
  label: string
  verdict: CheckVerdict
  detail: string | null
  rows: VerifyEvidenceRow[]
}

function missingRow(id: string, label: string, stoppedAt: string | null): VerifyTableRow {
  return {
    id,
    label,
    verdict: 'INCONCLUSIVE',
    detail: stoppedAt === null ? 'Not evaluated.' : `Not evaluated — verification stopped at ${stoppedAt}.`,
    rows: [],
  }
}

/** First non-passing check across identity + agent parts (failure ordering). */
function firstUnresolved(result: VerifyResponse): string | null {
  for (const check of [...result.identity.checks, ...result.valenAgent.checks]) {
    if (check.verdict !== 'PASS') return check.name
  }
  return null
}

function worstOf(...verdicts: CheckVerdict[]): CheckVerdict {
  if (verdicts.includes('FAIL')) return 'FAIL'
  if (verdicts.includes('INCONCLUSIVE')) return 'INCONCLUSIVE'
  return 'PASS'
}

/**
 * Map the raw B1-B9 checks plus the cross-check onto the seven judge
 * table rows. Missing checks (the verifier short-circuits on failure)
 * render as INCONCLUSIVE with the stopping point named — never as PASS,
 * and never silently dropped.
 */
export function buildVerifyTable(result: VerifyResponse): VerifyTableRow[] {
  const byName = new Map<string, VerifyCheck>()
  for (const check of [...result.identity.checks, ...result.valenAgent.checks]) {
    byName.set(check.name, check)
  }
  const stoppedAt = firstUnresolved(result)
  const registry = byName.get('B7-agent-registry')

  const subRow = (prefix: string): VerifyEvidenceRow | undefined =>
    registry?.rows.find((row) => row.raw.startsWith(prefix))

  const registered = subRow('walletToAgent=')
  const authorized = subRow('isAuthorizedWallet(')

  const cardChecks = [byName.get('B6-agent-card'), byName.get('B6-card-badge')].filter(
    (c): c is VerifyCheck => c !== undefined
  )
  const cardVerdict: CheckVerdict =
    cardChecks.length < 2
      ? 'INCONCLUSIVE'
      : worstOf(cardChecks[0].verdict, cardChecks[1].verdict)

  const cross = result.concordiumCrossCheck
  const crossRow: VerifyTableRow =
    cross === null
      ? { id: 'xchain', label: 'Cross-chain consistency', verdict: 'INCONCLUSIVE', detail: 'Cross-check unavailable.', rows: [] }
      : cross.agreement
        ? { id: 'xchain', label: 'Cross-chain consistency', verdict: 'PASS', detail: 'Hosted registry reads agree with local verification.', rows: [] }
        : cross.status === 'compared'
          ? { id: 'xchain', label: 'Cross-chain consistency', verdict: 'FAIL', detail: 'Hosted reads disagree with local verification — see evidence.', rows: [] }
          : {
              id: 'xchain',
              label: 'Cross-chain consistency',
              verdict: 'INCONCLUSIVE',
              detail: cross.pendingNotice ?? 'Cross-check incomplete; local verdict stands on its own evidence.',
              rows: [],
            }

  return [
    registry === undefined || registered === undefined
      ? missingRow('registry', 'Valen Agent Registry', stoppedAt)
      : {
          id: 'registry',
          label: 'Valen Agent Registry',
          verdict: registered.verdict,
          detail: registered.derived,
          rows: [registered],
        },
    registry === undefined
      ? missingRow('walletAuth', 'Wallet authorization', stoppedAt)
      : authorized === undefined
        ? {
            id: 'walletAuth',
            label: 'Wallet authorization',
            verdict: 'INCONCLUSIVE',
            detail: 'Not applicable — the wallet is not registered, so authorization was not checked.',
            rows: [],
          }
      : {
          id: 'walletAuth',
          label: 'Wallet authorization',
          verdict: authorized.verdict,
          detail: authorized.derived,
          rows: [authorized],
        },
    byName.get('B3-cis8-binding') === undefined
      ? missingRow('cis8', 'Concordium CIS-8 binding', stoppedAt)
      : {
          id: 'cis8',
          label: 'Concordium CIS-8 binding',
          verdict: (byName.get('B3-cis8-binding') as VerifyCheck).verdict,
          detail: (byName.get('B3-cis8-binding') as VerifyCheck).rows[0]?.derived ?? null,
          rows: (byName.get('B3-cis8-binding') as VerifyCheck).rows,
        },
    byName.get('B4-reverse-lookup') === undefined
      ? missingRow('cis8004', 'Concordium CIS-8004 registration', stoppedAt)
      : {
          id: 'cis8004',
          label: 'Concordium CIS-8004 registration',
          verdict: (byName.get('B4-reverse-lookup') as VerifyCheck).verdict,
          detail: (byName.get('B4-reverse-lookup') as VerifyCheck).rows[0]?.derived ?? null,
          rows: (byName.get('B4-reverse-lookup') as VerifyCheck).rows,
        },
    byName.get('B5-agent-record') === undefined
      ? missingRow('erc8004', 'ERC-8004 agent record', stoppedAt)
      : {
          id: 'erc8004',
          label: 'ERC-8004 agent record',
          verdict: (byName.get('B5-agent-record') as VerifyCheck).verdict,
          detail: null,
          rows: (byName.get('B5-agent-record') as VerifyCheck).rows,
        },
    cardChecks.length === 0
      ? missingRow('card', 'Agent Card integrity', stoppedAt)
      : {
          id: 'card',
          label: 'Agent Card integrity',
          verdict: cardVerdict,
          detail:
            cardChecks.length < 2
              ? 'Partially evaluated — see evidence rows.'
              : (cardChecks[1].rows[0]?.derived ?? cardChecks[0].rows[0]?.derived ?? null),
          rows: cardChecks.flatMap((c) => c.rows),
        },
    crossRow,
  ]
}

export type OverallStatus = 'verified' | 'failed' | 'inconclusive'

/**
 * Overall judge verdict. FAIL requires a failed identity/agent check;
 * anything else short of verified is INCONCLUSIVE — an inconclusive
 * result is never presented as a pass or a fail. The hosted cross-check
 * is evidence only and cannot move this verdict (same rule as the
 * verifier itself).
 */
export function overallStatus(result: VerifyResponse): { status: OverallStatus; headline: string } {
  if (result.verifiedBorrower) {
    return { status: 'verified', headline: 'IDENTITY VERIFIED — BORROWING PERMITTED.' }
  }
  const checks = [...result.identity.checks, ...result.valenAgent.checks]
  if (checks.some((check) => check.verdict === 'FAIL')) {
    return { status: 'failed', headline: 'IDENTITY VERIFICATION FAILED — BORROWING NOT PERMITTED.' }
  }
  return { status: 'inconclusive', headline: 'INCONCLUSIVE — VERIFICATION COULD NOT COMPLETE.' }
}

/** Client-side shape check mirroring the backend (backend re-validates). */
export function validateVerifyForm(
  wallet: string,
  publicKey: string
): { wallet?: string; publicKey?: string } {
  const errors: { wallet?: string; publicKey?: string } = {}
  if (!/^0x[0-9a-fA-F]{40}$/.test(wallet.trim())) {
    errors.wallet = 'Enter a 0x address (40 hex chars).'
  }
  const key = publicKey.trim()
  if (key === '') {
    errors.publicKey = 'Public key is required.'
  } else if (key.length > 2048) {
    errors.publicKey = 'Public key is too long.'
  } else {
    const bare = key.startsWith('0x') || key.startsWith('0X') ? key.slice(2) : key
    const ok =
      /^[0-9a-fA-F]+$/.test(bare) &&
      (bare.length === 128 || (bare.length === 130 && bare.toLowerCase().startsWith('04')))
    if (!ok) errors.publicKey = 'Enter a 65-byte 04-prefixed or 64-byte bare hex key.'
  }
  return errors
}

export function arcAddressUrl(address: string): string {
  return `${ARC_EXPLORER}/address/${address}`
}

export function arcTxUrl(hash: string): string {
  return `${ARC_EXPLORER}/tx/${hash}`
}

/**
 * Render a card URL as a link only when it points at the allowlisted
 * raw.githubusercontent.com host over HTTPS; otherwise plain text.
 */
export function safeCardUrl(url: string | null | undefined): string | null {
  if (typeof url !== 'string' || url === '') return null
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:') return null
    if (parsed.hostname.toLowerCase() !== 'raw.githubusercontent.com') return null
    return url
  } catch {
    return null
  }
}

/** The on-chain agent card URL, recovered from the B6 evidence endpoint. */
export function cardEndpoint(result: VerifyResponse): string | null {
  for (const check of result.identity.checks) {
    if (check.name !== 'B6-agent-card') continue
    for (const row of check.rows) {
      if (typeof row.endpoint === 'string' && row.endpoint !== '') return row.endpoint
    }
  }
  return null
}
