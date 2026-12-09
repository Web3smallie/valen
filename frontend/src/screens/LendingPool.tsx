import { useEffect, useState } from 'react'
import { Wallet, Info, ExternalLink, CheckCircle } from 'lucide-react'
import { Card, CardLabel, CardValue } from '@/components/ui/Card'
import { StatRow } from '@/components/ui/StatRow'
import { PageSpinner } from '@/components/ui/Spinner'
import { ErrorState } from '@/components/ui/ErrorState'
import { useApi } from '@/hooks/useApi'
import { api } from '@/lib/api'
import { fmtUsdc } from '@/lib/format'
import {
  useAccount,
  useChainId,
  useReadContract,
  useSwitchChain,
  useWaitForTransactionReceipt,
  useWriteContract,
} from 'wagmi'
import { ConnectKitButton } from 'connectkit'
import {
  ARC_TESTNET_CHAIN_ID,
  LIQUIDITY_POOL_ADDRESS,
  POOL_ABI,
  USDC_ABI,
  USDC_ADDRESS,
  describeLendingError,
  fmtShares,
  parseUsdcAmount,
  positionValue,
} from '@/lib/lending'

const LOAN_VAULT = '0x6F77979c0e2f6f8073FD6555c9A9d5883786AE19'
const LIQUIDITY_POOL = '0x04B22AD06256cFdD32546aCC6c40bFF9C3eFd061'
const ARC_EXPLORER = 'https://explorer.testnet.arc.io'

/**
 * Wallet-signed USDC approval → deposit flow against the deployed
 * LiquidityPool. Reads are pinned to Arc Testnet; writes require the
 * wallet to actually be on Arc (enforced by the switch gate below).
 * Deposits only — withdrawal transactions are deferred to a later release.
 */
function DepositCard() {
  const { address, isConnected } = useAccount()
  const chainId = useChainId()
  const [amount, setAmount] = useState('')
  const [tracked, setTracked] = useState<{ action: 'approve' | 'deposit'; hash: `0x${string}` } | null>(null)
  const [sharesBefore, setSharesBefore] = useState<bigint | null>(null)
  const [success, setSuccess] = useState<{ hash: `0x${string}`; sharesMinted: bigint } | null>(null)
  const [formError, setFormError] = useState<string | null>(null)

  const readsEnabled = isConnected && address !== undefined
  const balance = useReadContract({
    address: USDC_ADDRESS,
    abi: USDC_ABI,
    functionName: 'balanceOf',
    args: address ? [address] : undefined,
    chainId: ARC_TESTNET_CHAIN_ID,
    query: { enabled: readsEnabled },
  })
  const allowance = useReadContract({
    address: USDC_ADDRESS,
    abi: USDC_ABI,
    functionName: 'allowance',
    args: address ? [address, LIQUIDITY_POOL_ADDRESS] : undefined,
    chainId: ARC_TESTNET_CHAIN_ID,
    query: { enabled: readsEnabled },
  })
  const shares = useReadContract({
    address: LIQUIDITY_POOL_ADDRESS,
    abi: POOL_ABI,
    functionName: 'sharesOf',
    args: address ? [address] : undefined,
    chainId: ARC_TESTNET_CHAIN_ID,
    query: { enabled: readsEnabled },
  })
  const price = useReadContract({
    address: LIQUIDITY_POOL_ADDRESS,
    abi: POOL_ABI,
    functionName: 'sharePrice',
    chainId: ARC_TESTNET_CHAIN_ID,
    query: { enabled: readsEnabled },
  })

  const { switchChain, isPending: isSwitching, error: switchError } = useSwitchChain()
  const { writeContract, isPending: isSigning, error: writeError } = useWriteContract()
  const receipt = useWaitForTransactionReceipt({ hash: tracked?.hash })

  // Settle confirmed transactions: refresh reads, then report.
  useEffect(() => {
    if (!tracked || !receipt.isSuccess) return
    if (tracked.action === 'approve') {
      void allowance.refetch()
      setTracked(null)
      return
    }
    void (async () => {
      const fresh = await shares.refetch()
      const after = fresh.data ?? 0n
      setSuccess({ hash: tracked.hash, sharesMinted: sharesBefore === null ? 0n : after - sharesBefore })
      setTracked(null)
      setSharesBefore(null)
      void balance.refetch()
      void allowance.refetch()
      void price.refetch()
    })()
  }, [tracked, receipt.isSuccess, allowance, balance, price, shares, sharesBefore])

  useEffect(() => {
    if (tracked && receipt.isError) {
      setFormError(describeLendingError(receipt.error))
      setTracked(null)
    }
  }, [tracked, receipt.isError, receipt.error])

  if (!isConnected) {
    return (
      <div className="flex flex-col items-center gap-4 py-8">
        <p className="text-sm text-[var(--muted)] text-center max-w-xs">
          Connect your wallet to view your pool position and deposit USDC.
        </p>
        <ConnectKitButton />
      </div>
    )
  }

  if (chainId !== ARC_TESTNET_CHAIN_ID) {
    return (
      <div className="flex flex-col items-center gap-4 py-6">
        <p className="text-sm text-[var(--muted)] text-center max-w-xs">
          Your wallet is on the wrong network. Switch to Arc Testnet to lend.
        </p>
        <button
          onClick={() => switchChain({ chainId: ARC_TESTNET_CHAIN_ID })}
          disabled={isSwitching}
          className="rounded-xl bg-[var(--accent)] px-4 py-2.5 text-sm font-semibold text-white transition-opacity disabled:opacity-40"
        >
          {isSwitching ? 'Switching…' : 'Switch to Arc Testnet'}
        </button>
        {switchError && (
          <p className="text-[11px] text-[var(--danger)] text-center max-w-xs">
            {describeLendingError(switchError)}
          </p>
        )}
      </div>
    )
  }

  const parsed = parseUsdcAmount(amount)
  const amountError =
    amount.trim() === ''
      ? null
      : parsed === null
        ? 'Enter a USDC amount greater than zero (up to 6 decimals).'
        : balance.data !== undefined && parsed > balance.data
          ? 'Amount exceeds your USDC balance.'
          : null
  const needsApproval = allowance.data !== undefined && parsed !== null && allowance.data < parsed
  const busy = isSigning || tracked !== null
  const canApprove = parsed !== null && amountError === null && needsApproval && !busy
  const canDeposit =
    parsed !== null && amountError === null && !needsApproval && allowance.data !== undefined && !busy
  const displayError = formError ?? (writeError ? describeLendingError(writeError) : null)
  const statusLine = isSigning
    ? 'Waiting for wallet signature…'
    : tracked !== null && !receipt.isSuccess && !receipt.isError
      ? tracked.action === 'approve'
        ? 'Confirming approval on-chain…'
        : 'Confirming deposit on-chain…'
      : null

  const submitApprove = () => {
    if (parsed === null) return
    setFormError(null)
    setSuccess(null)
    writeContract(
      {
        address: USDC_ADDRESS,
        abi: USDC_ABI,
        functionName: 'approve',
        args: [LIQUIDITY_POOL_ADDRESS, parsed],
        chainId: ARC_TESTNET_CHAIN_ID,
      },
      {
        onSuccess: (hash) => setTracked({ action: 'approve', hash }),
        onError: (e) => setFormError(describeLendingError(e)),
      },
    )
  }

  const submitDeposit = () => {
    if (parsed === null) return
    setFormError(null)
    setSuccess(null)
    setSharesBefore(shares.data ?? 0n)
    writeContract(
      {
        address: LIQUIDITY_POOL_ADDRESS,
        abi: POOL_ABI,
        functionName: 'deposit',
        args: [parsed],
        chainId: ARC_TESTNET_CHAIN_ID,
      },
      {
        onSuccess: (hash) => setTracked({ action: 'deposit', hash }),
        onError: (e) => {
          setFormError(describeLendingError(e))
          setSharesBefore(null)
        },
      },
    )
  }

  return (
    <div>
      <div className="rounded-xl bg-[var(--warning-dim)] border border-[var(--warning-border)] p-3 mb-4">
        <p className="text-[11px] text-[var(--warning)] leading-relaxed">
          <strong>Testnet USDC funding notice:</strong> deposits need Arc Testnet USDC in the
          connected wallet. Ask the demo operator for the current testnet funding route — no
          faucet link is published in this app.
        </p>
      </div>

      <div className="space-y-0 mb-4">
        <StatRow
          label="Your USDC balance"
          value={balance.data !== undefined ? fmtUsdc(balance.data) : balance.isLoading ? '…' : '—'}
        />
        <StatRow
          label="Your pool shares"
          value={shares.data !== undefined ? fmtShares(shares.data) : shares.isLoading ? '…' : '—'}
        />
        <StatRow
          label="Est. position value"
          value={
            shares.data !== undefined && price.data !== undefined
              ? fmtUsdc(positionValue(shares.data, price.data))
              : '—'
          }
        />
      </div>

      {success && (
        <div className="rounded-xl border border-[var(--success)] p-3 mb-4">
          <div className="flex items-start gap-2">
            <CheckCircle className="w-4 h-4 text-[var(--success)] shrink-0 mt-0.5" />
            <div className="min-w-0">
              <p className="text-xs font-semibold text-[var(--ink)]">Deposit confirmed</p>
              <p className="text-[11px] text-[var(--muted)]">
                Received {fmtShares(success.sharesMinted)} pool shares.
              </p>
              <a
                href={`${ARC_EXPLORER}/tx/${success.hash}`}
                target="_blank"
                rel="noreferrer"
                className="mono text-[10px] text-[var(--accent)] hover:underline flex items-center gap-1 mt-1"
              >
                View transaction <ExternalLink className="w-3 h-3" />
              </a>
            </div>
          </div>
        </div>
      )}

      <label
        htmlFor="lend-amount"
        className="block text-[11px] font-medium text-[var(--muted)] mb-1.5"
      >
        Amount (USDC)
      </label>
      <input
        id="lend-amount"
        value={amount}
        onChange={(e) => {
          setAmount(e.target.value)
          setSuccess(null)
          setFormError(null)
        }}
        inputMode="decimal"
        placeholder="10.00"
        disabled={busy}
        className="w-full rounded-xl border border-[var(--border)] bg-[var(--surface)] px-3 py-2.5 text-sm text-[var(--ink)] placeholder:text-[var(--subtle)] focus:outline-none focus:border-[var(--highlight)] disabled:opacity-50 mb-1"
      />
      {amountError ? (
        <p className="text-[11px] text-[var(--danger)] mb-3">{amountError}</p>
      ) : (
        <p className="text-[11px] text-[var(--subtle)] mb-3">
          {allowance.data === undefined
            ? 'Checking pool allowance…'
            : needsApproval
              ? 'Step 1 of 2: approve the pool to pull this USDC.'
              : 'Pool allowance sufficient — ready to deposit.'}
        </p>
      )}

      <div className="space-y-2">
        {needsApproval && (
          <button
            onClick={submitApprove}
            disabled={!canApprove}
            className="w-full rounded-xl bg-[var(--accent)] px-3 py-2.5 text-sm font-semibold text-white transition-opacity disabled:opacity-40"
          >
            {tracked?.action === 'approve' ? 'Confirming approval…' : 'Approve USDC'}
          </button>
        )}
        <button
          onClick={submitDeposit}
          disabled={!canDeposit}
          className="w-full rounded-xl bg-[var(--accent)] px-3 py-2.5 text-sm font-semibold text-white transition-opacity disabled:opacity-40"
        >
          {tracked?.action === 'deposit' ? 'Confirming deposit…' : 'Deposit USDC'}
        </button>
      </div>

      {statusLine && (
        <p className="text-[11px] text-[var(--muted)] text-center mt-3">{statusLine}</p>
      )}
      {displayError && (
        <p className="text-[11px] text-[var(--danger)] text-center mt-3">{displayError}</p>
      )}

      <div className="mt-4 space-y-2 border-t border-[var(--border)] pt-3">
        <p className="text-[11px] text-[var(--muted)] leading-relaxed">
          Withdrawals are not part of this release. When enabled, payouts are limited to idle
          pool liquidity — funds deployed to active loans cannot be withdrawn until loans repay.
        </p>
        <p className="text-[11px] text-[var(--muted)] leading-relaxed">
          Pool shares track pro-rata pool value only. Returns are variable and not guaranteed.
        </p>
      </div>
    </div>
  )
}

export function LendingPool() {
  const pool = useApi(() => api.pool())

  return (
    <div className="space-y-6">
      <div>
        <h1 className="display text-2xl font-semibold text-[var(--ink)]">Lending Pool</h1>
        <p className="text-sm text-[var(--muted)] mt-0.5">Supply USDC to fund collateral-backed agent loans</p>
      </div>

      {pool.isLoading && <PageSpinner />}
      {pool.isError && <ErrorState message={pool.error ?? undefined} onRetry={pool.refetch} />}

      {pool.data && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-3 gap-3">
            <Card>
              <CardLabel>Total Pool Liquidity</CardLabel>
              <CardValue>
                {fmtUsdc((BigInt(pool.data.idleLedger) + BigInt(pool.data.totalDeployed)).toString())}
              </CardValue>
            </Card>
            <Card>
              <CardLabel>Idle</CardLabel>
              <CardValue className="text-[var(--success)]">{fmtUsdc(pool.data.idleLedger)}</CardValue>
            </Card>
            <Card>
              <CardLabel>Deployed</CardLabel>
              <CardValue className="text-[var(--warning)]">{fmtUsdc(pool.data.totalDeployed)}</CardValue>
            </Card>
          </div>

          <div className="grid lg:grid-cols-2 gap-4">
            <Card>
              <h3 className="text-sm font-semibold text-[var(--ink)] mb-4">Pool Details</h3>
              <div className="space-y-0">
                <StatRow label="Active Loans" value={pool.data.activeLoanCount} />
                <StatRow label="LiquidityPool contract" value={
                  <a href={`${ARC_EXPLORER}/address/${LIQUIDITY_POOL}`} target="_blank" rel="noreferrer"
                     className="mono text-[10px] text-[var(--accent)] hover:underline flex items-center gap-1">
                    {LIQUIDITY_POOL.slice(0, 10)}… <ExternalLink className="w-3 h-3" />
                  </a>
                } />
                <StatRow label="LoanVault contract" value={
                  <a href={`${ARC_EXPLORER}/address/${LOAN_VAULT}`} target="_blank" rel="noreferrer"
                     className="mono text-[10px] text-[var(--accent)] hover:underline flex items-center gap-1">
                    {LOAN_VAULT.slice(0, 10)}… <ExternalLink className="w-3 h-3" />
                  </a>
                } />
                <StatRow label="Collateral assets" value="USDC, EURC" />
              </div>
            </Card>

            <Card>
              <div className="flex items-center gap-2 mb-4">
                <Wallet className="w-4 h-4 text-[var(--accent)]" />
                <h3 className="text-sm font-semibold text-[var(--ink)]">Lend USDC</h3>
              </div>
              <DepositCard />
            </Card>
          </div>
        </>
      )}

      <Card>
        <div className="flex items-start gap-2 mb-3">
          <Info className="w-4 h-4 text-[var(--accent)] shrink-0 mt-0.5" />
          <h3 className="text-sm font-semibold text-[var(--ink)]">About the lending pool</h3>
        </div>
        <p className="text-xs text-[var(--muted)] leading-relaxed">
          The Valen LiquidityPool holds USDC supplied by human lenders. When a collateral-backed agent loan is approved, funds move from the pool to the LoanVault, then to the borrower's credit wallet. Repayments flow through the RevenueRouter, which splits principal recovery to the pool and retains a reserve share. The pool tracks idle vs deployed capital at all times.
        </p>
      </Card>
    </div>
  )
}
