import { useState } from 'react'
import { ShieldCheck, ExternalLink } from 'lucide-react'
import { Card } from '@/components/ui/Card'
import { Badge } from '@/components/ui/Badge'
import { StatRow } from '@/components/ui/StatRow'
import { PageSpinner } from '@/components/ui/Spinner'
import { ErrorState } from '@/components/ui/ErrorState'
import { api } from '@/lib/api'
import {
  REGISTERED_BORROWER,
  UNREGISTERED_FIXTURE,
  arcAddressUrl,
  buildVerifyTable,
  cardEndpoint,
  overallStatus,
  safeCardUrl,
  validateVerifyForm,
  type CheckVerdict,
  type VerifyResponse,
} from '@/lib/verify'

function VerdictBadge({ verdict }: { verdict: CheckVerdict }) {
  const variant = verdict === 'PASS' ? 'success' : verdict === 'FAIL' ? 'danger' : 'warning'
  return <Badge variant={variant}>{verdict}</Badge>
}

const INPUT_CLASS =
  'w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-xs mono text-[var(--ink)] placeholder:text-[var(--subtle)] focus:outline-none focus:border-[var(--highlight)] disabled:opacity-50'

const PRESET_BUTTON =
  'rounded-lg border border-[var(--border)] px-2.5 py-1.5 text-[11px] font-medium text-[var(--muted)] hover:text-[var(--ink-2)] hover:border-[var(--border-strong)] transition-colors disabled:opacity-50'

export function Verify() {
  const [wallet, setWallet] = useState(REGISTERED_BORROWER.wallet)
  const [publicKey, setPublicKey] = useState(REGISTERED_BORROWER.publicKey)
  const [fieldErrors, setFieldErrors] = useState<{ wallet?: string; publicKey?: string }>({})
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<VerifyResponse | null>(null)
  const [apiError, setApiError] = useState<string | null>(null)

  const submit = async () => {
    const errors = validateVerifyForm(wallet, publicKey)
    setFieldErrors(errors)
    if (errors.wallet !== undefined || errors.publicKey !== undefined) return
    setRunning(true)
    setApiError(null)
    try {
      const verdict = await api.verifyBorrower(wallet.trim(), publicKey.trim())
      setResult(verdict)
    } catch (error) {
      const status = (error as Error & { status?: number }).status
      const retryable = status === 429 || status === 503 || status === 504
      setApiError(`${error instanceof Error ? error.message : 'Verification failed.'}${retryable ? ' Retry shortly.' : ''}`)
    } finally {
      setRunning(false)
    }
  }

  const applyPreset = (preset: { wallet: string; publicKey: string }) => {
    setWallet(preset.wallet)
    setPublicKey(preset.publicKey)
    setFieldErrors({})
    setResult(null)
    setApiError(null)
  }

  const overall = result === null ? null : overallStatus(result)
  const table = result === null ? [] : buildVerifyTable(result)
  const cardUrl = result === null ? null : safeCardUrl(cardEndpoint(result))

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <div className="w-8 h-8 rounded-xl bg-[var(--accent)] flex items-center justify-center">
          <ShieldCheck className="w-4 h-4 text-white" />
        </div>
        <div>
          <h1 className="display text-2xl font-semibold text-[var(--ink)]">Borrower Verification</h1>
          <p className="text-sm text-[var(--muted)] mt-0.5">
            Independent testnet identity verification — not KYC, not proof of a real-world person
          </p>
        </div>
      </div>

      <Card>
        <h3 className="text-sm font-semibold text-[var(--ink)] mb-4">Verification console</h3>
        <div className="flex flex-wrap gap-2 mb-4">
          <button className={PRESET_BUTTON} disabled={running} onClick={() => applyPreset(REGISTERED_BORROWER)}>
            Registered borrower
          </button>
          <button className={PRESET_BUTTON} disabled={running} onClick={() => applyPreset(UNREGISTERED_FIXTURE)}>
            Unregistered test identity
          </button>
        </div>
        <label htmlFor="verify-wallet" className="block text-[11px] font-medium text-[var(--muted)] mb-1.5">
          Wallet address
        </label>
        <input
          id="verify-wallet"
          value={wallet}
          onChange={(e) => setWallet(e.target.value)}
          placeholder="0x…"
          disabled={running}
          spellCheck={false}
          className={`${INPUT_CLASS} mb-1`}
        />
        {fieldErrors.wallet !== undefined && (
          <p className="text-[11px] text-[var(--danger)] mb-3">{fieldErrors.wallet}</p>
        )}
        <label htmlFor="verify-pubkey" className="block text-[11px] font-medium text-[var(--muted)] mb-1.5 mt-3">
          Public key (65-byte 04-prefixed or 64-byte bare hex)
        </label>
        <input
          id="verify-pubkey"
          value={publicKey}
          onChange={(e) => setPublicKey(e.target.value)}
          placeholder="04…"
          disabled={running}
          spellCheck={false}
          className={`${INPUT_CLASS} mb-1`}
        />
        {fieldErrors.publicKey !== undefined && (
          <p className="text-[11px] text-[var(--danger)] mb-3">{fieldErrors.publicKey}</p>
        )}
        <button
          onClick={() => void submit()}
          disabled={running}
          className="w-full rounded-xl bg-[var(--accent)] px-3 py-2.5 text-sm font-semibold text-white transition-opacity disabled:opacity-40 mt-4"
        >
          {running ? 'Verifying…' : 'Verify borrower'}
        </button>
        {running && (
          <div className="mt-4">
            <PageSpinner />
            <p className="text-[11px] text-[var(--muted)] text-center mt-2">
              Running identity checks B1–B9 against Arc and Concordium testnets…
            </p>
          </div>
        )}
        {apiError !== null && !running && (
          <div className="mt-4">
            <ErrorState message={apiError} onRetry={() => void submit()} />
          </div>
        )}
      </Card>

      {result !== null && overall !== null && (
        <>
          <Card>
            <div className="flex items-center gap-2 mb-3">
              <Badge variant={overall.status === 'verified' ? 'success' : overall.status === 'failed' ? 'danger' : 'warning'}>
                {overall.status.toUpperCase()}
              </Badge>
            </div>
            <p className="text-sm font-semibold text-[var(--ink)]">{overall.headline}</p>
            <p className="mono text-[11px] text-[var(--muted)] mt-1">{result.summary}</p>
            <div className="space-y-0 mt-4">
              <StatRow label="Wallet" value={
                <a href={arcAddressUrl(result.input.wallet)} target="_blank" rel="noreferrer"
                   className="mono text-[10px] text-[var(--accent)] hover:underline flex items-center gap-1">
                  {result.input.wallet} <ExternalLink className="w-3 h-3" />
                </a>
              } />
              <StatRow label="Agent ID" value={result.valenAgent.agentId ?? '—'} />
              <StatRow label="ERC-8004 token ID" value={result.tokenId ?? '—'} />
              <StatRow label="Concordium operator" value={
                <span className="mono text-[10px]">{result.operatorAccount ?? '—'}</span>
              } />
              <StatRow label="Arc evidence block" value={result.arcBlock ?? '—'} />
              <StatRow label="Concordium evidence block" value={result.concordiumBlock ?? '—'} />
              {cardUrl !== null && (
                <StatRow label="Agent Card" value={
                  <a href={cardUrl} target="_blank" rel="noreferrer"
                     className="mono text-[10px] text-[var(--accent)] hover:underline flex items-center gap-1">
                    raw.githubusercontent.com <ExternalLink className="w-3 h-3" />
                  </a>
                } />
              )}
            </div>
          </Card>

          <Card>
            <h3 className="text-sm font-semibold text-[var(--ink)] mb-4">Verification checks</h3>
            <div className="space-y-3">
              {table.map((row) => (
                <div key={row.id} className="rounded-xl border border-[var(--border)] p-3">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-[var(--ink-2)]">{row.label}</span>
                    <VerdictBadge verdict={row.verdict} />
                  </div>
                  {row.detail !== null && (
                    <p className="text-[11px] text-[var(--muted)] mt-1">{row.detail}</p>
                  )}
                  {row.rows.length > 0 && (
                    <details className="mt-2">
                      <summary className="text-[11px] text-[var(--accent)] cursor-pointer hover:underline">
                        Evidence ({row.rows.length} row{row.rows.length === 1 ? '' : 's'})
                      </summary>
                      <div className="mt-2 space-y-2">
                        {row.rows.map((ev, i) => (
                          <div key={i} className="rounded-lg bg-[var(--surface-muted)] p-2">
                            <div className="flex items-center justify-between gap-2 mb-1">
                              <span className="mono text-[10px] text-[var(--muted)]">{ev.check} · {ev.block}</span>
                              <VerdictBadge verdict={ev.verdict} />
                            </div>
                            <p className="mono text-[10px] text-[var(--ink-2)] break-all">raw: {ev.raw}</p>
                            <p className="mono text-[10px] text-[var(--muted)] break-all">derived: {ev.derived}</p>
                            <p className="mono text-[10px] text-[var(--subtle)] break-all">via {ev.source} · {ev.endpoint}</p>
                          </div>
                        ))}
                      </div>
                    </details>
                  )}
                </div>
              ))}
            </div>
          </Card>

          {result.nextSteps.length > 0 && (
            <Card>
              <h3 className="text-sm font-semibold text-[var(--ink)] mb-3">Next steps</h3>
              <ul className="space-y-1.5">
                {result.nextSteps.map((step, i) => (
                  <li key={i} className="text-[11px] text-[var(--muted)] leading-relaxed">• {step}</li>
                ))}
              </ul>
            </Card>
          )}
        </>
      )}

      <Card>
        <p className="text-[11px] text-[var(--muted)] leading-relaxed">
          This console verifies testnet protocol identity only: that a Concordium identity stands
          behind an Arc wallet and that the wallet is a registered, authorized Valen agent. It is
          not KYC and proves nothing about any real-world person. Evidence rows show exactly what
          each chain returned so any result can be inspected independently.
        </p>
      </Card>
    </div>
  )
}
