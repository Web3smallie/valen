/**
 * Pure verification-console logic: fixtures, verdict mapping, overall
 * states, input validation, and link safety. No DOM required.
 */
import { describe, expect, it } from 'vitest'
import {
  buildVerifyTable,
  cardEndpoint,
  overallStatus,
  REGISTERED_BORROWER,
  safeCardUrl,
  UNREGISTERED_FIXTURE,
  validateVerifyForm,
  type VerifyResponse,
} from './verify'

function check(name: string, verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE', rows: Array<{ raw: string; derived: string; verdict: 'PASS' | 'FAIL' | 'INCONCLUSIVE' }> = []) {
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

function resultFixture(overrides: Partial<VerifyResponse> = {}): VerifyResponse {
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
          { raw: 'isAuthorizedWallet(1)=true', derived: 'wallet authorized for its agent', verdict: 'PASS' },
        ]),
      ],
    },
    recipientApproval: { approved: null, label: null, categoryHex: null, checks: [] },
    operatorAccount: '4Test',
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

describe('fixtures', () => {
  it('registered borrower matches the known on-chain identity shape', () => {
    expect(REGISTERED_BORROWER.wallet).toBe('0x786d491Fb520F3D9D9c7e62156C879fe52d6921E')
    expect(REGISTERED_BORROWER.publicKey).toMatch(/^04[0-9a-f]{128}$/)
  })

  it('unregistered fixture is well-formed but a different identity', () => {
    expect(UNREGISTERED_FIXTURE.wallet).toMatch(/^0x[0-9a-fA-F]{40}$/)
    expect(UNREGISTERED_FIXTURE.publicKey).toMatch(/^0x04[0-9a-f]{128}$/)
    expect(UNREGISTERED_FIXTURE.wallet.toLowerCase()).not.toBe(REGISTERED_BORROWER.wallet.toLowerCase())
  })
})

describe('buildVerifyTable', () => {
  it('maps all seven rows from a passing verdict', () => {
    const table = buildVerifyTable(resultFixture())
    expect(table.map((r) => r.id)).toEqual(['registry', 'walletAuth', 'cis8', 'cis8004', 'erc8004', 'card', 'xchain'])
    expect(table.every((r) => r.verdict === 'PASS')).toBe(true)
  })

  it('splits B7 registry and authorization sub-rows', () => {
    const table = buildVerifyTable(resultFixture())
    expect(table[0].detail).toContain('registered')
    expect(table[1].detail).toContain('authorized')
  })

  it('marks authorization not-applicable when the wallet is unregistered', () => {
    const unregistered = resultFixture({
      verifiedBorrower: false,
      valenAgent: {
        verdict: 'FAIL',
        agentId: null,
        checks: [check('B7-agent-registry', 'FAIL', [{ raw: 'walletToAgent=0', derived: 'wallet NOT registered', verdict: 'FAIL' }])],
      },
    })
    const table = buildVerifyTable(unregistered)
    expect(table[0].verdict).toBe('FAIL')
    expect(table[1].verdict).toBe('INCONCLUSIVE')
    expect(table[1].detail).toContain('not registered')
  })

  it('marks unreachable checks inconclusive with the stopping point named', () => {
    const partial = resultFixture({
      verifiedBorrower: false,
      identity: {
        verdict: 'FAIL',
        checks: [check('B1-chain-id', 'PASS'), check('B2-key-derivation', 'FAIL')],
      },
    })
    const table = buildVerifyTable(partial)
    const cis8 = table.find((r) => r.id === 'cis8')
    expect(cis8?.verdict).toBe('INCONCLUSIVE')
    expect(cis8?.detail).toContain('B2-key-derivation')
  })

  it('fails the card row when either card check fails', () => {
    const base = resultFixture()
    const mixed = resultFixture({
      verifiedBorrower: false,
      identity: {
        verdict: 'FAIL',
        checks: base.identity.checks.map((c) => (c.name === 'B6-card-badge' ? { ...c, verdict: 'FAIL' as const } : c)),
      },
    })
    expect(buildVerifyTable(mixed).find((r) => r.id === 'card')?.verdict).toBe('FAIL')
  })

  it('maps cross-check agreement, pending, and disagreement honestly', () => {
    const agreed = buildVerifyTable(resultFixture()).find((r) => r.id === 'xchain')
    expect(agreed?.verdict).toBe('PASS')
    const pending = buildVerifyTable(
      resultFixture({ concordiumCrossCheck: { status: 'pending', agreement: false, pendingNotice: 'wait', lagWarning: '', fromCache: false } })
    ).find((r) => r.id === 'xchain')
    expect(pending?.verdict).toBe('INCONCLUSIVE')
    const clash = buildVerifyTable(
      resultFixture({ concordiumCrossCheck: { status: 'compared', agreement: false, pendingNotice: null, lagWarning: '', fromCache: false } })
    ).find((r) => r.id === 'xchain')
    expect(clash?.verdict).toBe('FAIL')
    const missing = buildVerifyTable(resultFixture({ concordiumCrossCheck: null })).find((r) => r.id === 'xchain')
    expect(missing?.verdict).toBe('INCONCLUSIVE')
  })
})

describe('overallStatus', () => {
  it('verifies only on verifiedBorrower', () => {
    expect(overallStatus(resultFixture()).status).toBe('verified')
  })

  it('fails with the exact required headline on any check failure', () => {
    const failed = resultFixture({
      verifiedBorrower: false,
      identity: { verdict: 'FAIL', checks: [check('B3-cis8-binding', 'FAIL')] },
    })
    const out = overallStatus(failed)
    expect(out.status).toBe('failed')
    expect(out.headline).toBe('IDENTITY VERIFICATION FAILED — BORROWING NOT PERMITTED.')
  })

  it('reports inconclusive when nothing failed but verification is incomplete', () => {
    const grey = resultFixture({
      verifiedBorrower: false,
      identity: { verdict: 'INCONCLUSIVE', checks: [check('B3-cis8-binding', 'INCONCLUSIVE')] },
      valenAgent: { verdict: 'PASS', agentId: null, checks: [] },
    })
    expect(overallStatus(grey).status).toBe('inconclusive')
  })

  it('never lets cross-check disagreement overturn a verified verdict', () => {
    const out = overallStatus(
      resultFixture({ concordiumCrossCheck: { status: 'compared', agreement: false, pendingNotice: null, lagWarning: '', fromCache: false } })
    )
    expect(out.status).toBe('verified')
  })
})

describe('validateVerifyForm', () => {
  it('accepts the registered preset', () => {
    expect(validateVerifyForm(REGISTERED_BORROWER.wallet, REGISTERED_BORROWER.publicKey)).toEqual({})
  })

  it('rejects malformed wallets and keys per field', () => {
    expect(validateVerifyForm('0x123', REGISTERED_BORROWER.publicKey)).toHaveProperty('wallet')
    expect(validateVerifyForm(REGISTERED_BORROWER.wallet, '')).toHaveProperty('publicKey')
    expect(validateVerifyForm(REGISTERED_BORROWER.wallet, '04ab')).toHaveProperty('publicKey')
    expect(validateVerifyForm(REGISTERED_BORROWER.wallet, 'zz'.repeat(64))).toHaveProperty('publicKey')
  })
})

describe('link safety', () => {
  it('links only allowlisted card hosts', () => {
    expect(safeCardUrl('https://raw.githubusercontent.com/o/r/card.json')).toBe('https://raw.githubusercontent.com/o/r/card.json')
    expect(safeCardUrl('https://evil.example/card.json')).toBeNull()
    expect(safeCardUrl('http://raw.githubusercontent.com/o/r/card.json')).toBeNull()
    expect(safeCardUrl(null)).toBeNull()
  })

  it('recovers the card URL from B6 evidence endpoints', () => {
    const base = resultFixture()
    const withEndpoint = resultFixture({
      identity: {
        verdict: 'PASS',
        checks: base.identity.checks.map((c) =>
          c.name === 'B6-agent-card'
            ? { ...c, rows: [{ check: c.name, source: 's', endpoint: 'https://raw.githubusercontent.com/o/r/c.json', block: 'b', raw: 'r', derived: 'd', verdict: 'PASS' as const }] }
            : c
        ),
      },
    })
    expect(cardEndpoint(withEndpoint)).toBe('https://raw.githubusercontent.com/o/r/c.json')
    expect(cardEndpoint(resultFixture())).toBeNull()
  })
})
