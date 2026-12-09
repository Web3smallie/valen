/**
 * Verify console behavior: success, failure, inconclusive, loading,
 * invalid inputs, and API failure — with the backend client mocked.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { render, screen, cleanup } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Verify } from './Verify'
import { api } from '@/lib/api'
import { REGISTERED_BORROWER } from '@/lib/verify'
import type { VerifyResponse } from '@/lib/verify'

vi.mock('@/lib/api', () => ({ api: { verifyBorrower: vi.fn() } }))

const mockedVerify = vi.mocked(api.verifyBorrower)

type V = 'PASS' | 'FAIL' | 'INCONCLUSIVE'

function check(name: string, verdict: V, rows: Array<{ raw: string; derived: string; verdict: V }> = []) {
  return {
    name,
    verdict,
    rows: rows.map((r) => ({
      check: name,
      source: 'test',
      endpoint: 'test',
      block: 'test',
      raw: r.raw,
      derived: r.derived,
      verdict: r.verdict,
    })),
    notes: [],
  }
}

function response(overrides: Partial<VerifyResponse> = {}): VerifyResponse {
  return {
    input: { wallet: REGISTERED_BORROWER.wallet, publicKey: REGISTERED_BORROWER.publicKey },
    verifiedBorrower: true,
    identity: {
      verdict: 'PASS',
      checks: [
        check('B1-chain-id', 'PASS'),
        check('B2-key-derivation', 'PASS'),
        check('B3-cis8-binding', 'PASS'),
        check('B4-reverse-lookup', 'PASS'),
        check('B5-agent-record', 'PASS'),
        check('B6-agent-card', 'PASS'),
        check('B6-card-badge', 'PASS'),
        check('B9-toctou', 'PASS'),
      ],
    },
    valenAgent: {
      verdict: 'PASS',
      agentId: '1',
      checks: [
        check('B7-agent-registry', 'PASS', [
          { raw: 'walletToAgent=1', derived: 'wallet is registered', verdict: 'PASS' },
          { raw: 'isAuthorizedWallet(1)=true', derived: 'wallet authorized', verdict: 'PASS' },
        ]),
      ],
    },
    recipientApproval: { approved: null, label: null, categoryHex: null, checks: [] },
    operatorAccount: '4TestOperator',
    tokenId: '1574',
    cardHash: 'ab'.repeat(32),
    concordiumBlock: 'finalized #1',
    arcBlock: 'finalized #2',
    limits: [],
    concordiumCrossCheck: { status: 'compared', agreement: true, pendingNotice: null, lagWarning: '', fromCache: false },
    nextSteps: [],
    summary: 'verified',
    ...overrides,
  }
}

beforeEach(() => {
  mockedVerify.mockReset()
})

afterEach(() => {
  cleanup()
})

describe('Verify console', () => {
  it('verifies the prefilled registered borrower and renders evidence', async () => {
    mockedVerify.mockResolvedValueOnce(response())
    const user = userEvent.setup()
    render(<Verify />)
    expect((screen.getByLabelText(/wallet address/i) as HTMLInputElement).value).toBe(REGISTERED_BORROWER.wallet)
    await user.click(screen.getByRole('button', { name: /^verify borrower$/i }))
    expect(await screen.findByText('IDENTITY VERIFIED — BORROWING PERMITTED.')).toBeInTheDocument()
    expect(mockedVerify).toHaveBeenCalledWith(REGISTERED_BORROWER.wallet, REGISTERED_BORROWER.publicKey)
    expect(screen.getByText('Valen Agent Registry')).toBeInTheDocument()
    expect(screen.getByText('Cross-chain consistency')).toBeInTheDocument()
    expect(screen.getAllByText('PASS').length).toBeGreaterThanOrEqual(7)
    expect(screen.getByText('1574')).toBeInTheDocument()
  })

  it('shows the exact failure headline for a failed verification', async () => {
    mockedVerify.mockResolvedValueOnce(
      response({
        verifiedBorrower: false,
        identity: { verdict: 'FAIL', checks: [check('B3-cis8-binding', 'FAIL')] },
      })
    )
    const user = userEvent.setup()
    render(<Verify />)
    await user.click(screen.getByRole('button', { name: /^verify borrower$/i }))
    expect(await screen.findByText('IDENTITY VERIFICATION FAILED — BORROWING NOT PERMITTED.')).toBeInTheDocument()
    expect(screen.queryByText('IDENTITY VERIFIED — BORROWING PERMITTED.')).not.toBeInTheDocument()
  })

  it('shows inconclusive distinctly from failure', async () => {
    mockedVerify.mockResolvedValueOnce(
      response({
        verifiedBorrower: false,
        identity: { verdict: 'INCONCLUSIVE', checks: [check('B3-cis8-binding', 'INCONCLUSIVE')] },
      })
    )
    const user = userEvent.setup()
    render(<Verify />)
    await user.click(screen.getByRole('button', { name: /^verify borrower$/i }))
    expect(await screen.findByText('INCONCLUSIVE — VERIFICATION COULD NOT COMPLETE.')).toBeInTheDocument()
    expect(screen.queryByText('IDENTITY VERIFICATION FAILED — BORROWING NOT PERMITTED.')).not.toBeInTheDocument()
  })

  it('shows a loading state while the request is in flight', async () => {
    let release!: (value: VerifyResponse) => void
    mockedVerify.mockReturnValueOnce(new Promise<VerifyResponse>((resolve) => { release = resolve }))
    const user = userEvent.setup()
    render(<Verify />)
    await user.click(screen.getByRole('button', { name: /^verify borrower$/i }))
    expect(await screen.findByText(/Running identity checks/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /verifying/i })).toBeDisabled()
    release(response())
    expect(await screen.findByText('IDENTITY VERIFIED — BORROWING PERMITTED.')).toBeInTheDocument()
  })

  it('rejects invalid inputs without calling the API', async () => {
    const user = userEvent.setup()
    render(<Verify />)
    await user.clear(screen.getByLabelText(/wallet address/i))
    await user.type(screen.getByLabelText(/wallet address/i), '0x123')
    await user.click(screen.getByRole('button', { name: /^verify borrower$/i }))
    expect(await screen.findByText(/0x address/)).toBeInTheDocument()
    expect(mockedVerify).not.toHaveBeenCalled()
  })

  it('surfaces API failures with a working retry', async () => {
    mockedVerify.mockRejectedValueOnce(new Error('Verification timed out. Retry shortly.'))
    const user = userEvent.setup()
    render(<Verify />)
    await user.click(screen.getByRole('button', { name: /^verify borrower$/i }))
    expect(await screen.findByText(/Verification timed out/)).toBeInTheDocument()
    mockedVerify.mockResolvedValueOnce(response())
    await user.click(screen.getByRole('button', { name: /^retry$/i }))
    expect(await screen.findByText('IDENTITY VERIFIED — BORROWING PERMITTED.')).toBeInTheDocument()
  })

  it('switches presets for negative testing', async () => {
    const user = userEvent.setup()
    render(<Verify />)
    await user.click(screen.getByRole('button', { name: /unregistered test identity/i }))
    expect((screen.getByLabelText(/wallet address/i) as HTMLInputElement).value).not.toBe(REGISTERED_BORROWER.wallet)
  })
})
