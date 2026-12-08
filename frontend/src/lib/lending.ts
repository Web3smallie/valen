/**
 * Human-lender helpers for the existing LiquidityPool deposit flow.
 *
 * The deployed pool is permissionless: any wallet holding Arc Testnet USDC
 * calls `approve(pool, amount)` on the USDC precompile, then
 * `deposit(amount)` on the pool, and receives pro-rata shares. ABIs below
 * are the minimal fragments needed for that flow plus position reads —
 * they mirror the deployed contracts and must not drift from them.
 */

export const ARC_TESTNET_CHAIN_ID = 5042002;

export const LIQUIDITY_POOL_ADDRESS =
  '0x04B22AD06256cFdD32546aCC6c40bFF9C3eFd061' as const;
export const USDC_ADDRESS =
  '0x3600000000000000000000000000000000000000' as const;
export const USDC_DECIMALS = 6;

/** Minimal LiquidityPool fragment: deposit + position reads. */
export const POOL_ABI = [
  {
    type: 'function',
    name: 'deposit',
    inputs: [{ name: 'amount', type: 'uint256' }],
    outputs: [],
    stateMutability: 'nonpayable',
  },
  {
    type: 'function',
    name: 'sharesOf',
    inputs: [{ name: '', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
    stateMutability: 'view',
  },
  {
    type: 'function',
    name: 'sharePrice',
    inputs: [],
    outputs: [{ name: '', type: 'uint256' }],
    stateMutability: 'view',
  },
] as const;

/** Minimal ERC20 fragment for the USDC precompile. */
export const USDC_ABI = [
  {
    type: 'function',
    name: 'approve',
    inputs: [
      { name: 'spender', type: 'address' },
      { name: 'amount', type: 'uint256' },
    ],
    outputs: [{ name: '', type: 'bool' }],
    stateMutability: 'nonpayable',
  },
  {
    type: 'function',
    name: 'allowance',
    inputs: [
      { name: 'owner', type: 'address' },
      { name: 'spender', type: 'address' },
    ],
    outputs: [{ name: '', type: 'uint256' }],
    stateMutability: 'view',
  },
  {
    type: 'function',
    name: 'balanceOf',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ name: '', type: 'uint256' }],
    stateMutability: 'view',
  },
] as const;

/**
 * Strictly parse a human USDC amount ("10", "10.5", ".5" rejected) into
 * 6-decimal base units. Returns null for empty, malformed, zero, or
 * over-precision input — never throws, never floats.
 */
export function parseUsdcAmount(input: string): bigint | null {
  const trimmed = input.trim().replace(/,/g, '')
  if (!/^\d+(\.\d{1,6})?$/.test(trimmed)) return null
  const [whole, frac = ''] = trimmed.split('.') as [string, string?]
  const value = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, '0') || '0')
  return value > 0n ? value : null
}

/**
 * Pro-rata position value in USDC base units. sharePrice is 1e18-scaled
 * (1e18 = 1.0) and shares carry USDC decimals, so value = shares * price.
 */
export function positionValue(shares: bigint, sharePrice: bigint): bigint {
  return (shares * sharePrice) / 1_000_000_000_000_000_000n
}

/**
 * Format a raw 6-decimal share amount as plain units ("20.00") — shares
 * are not dollars, so unlike fmtUsdc this carries no $ prefix.
 */
export function fmtShares(raw: bigint | undefined): string {
  if (raw === undefined) return '—'
  const whole = raw / 1_000_000n
  const frac = (raw % 1_000_000n).toString().padStart(6, '0').slice(0, 2)
  return `${whole.toLocaleString()}.${frac}`
}

/** Map wallet/contract failures to one plain-language line for lenders. */
export function describeLendingError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? '')
  const lower = message.toLowerCase()
  if (
    lower.includes('user rejected') ||
    lower.includes('user denied') ||
    lower.includes('rejected the request') ||
    lower.includes('denied transaction signature')
  ) {
    return 'Transaction was rejected in the wallet. Nothing was submitted.'
  }
  if (lower.includes('insufficient funds') || lower.includes('insufficient balance')) {
    return 'Insufficient funds for this transaction (amount plus gas).'
  }
  if (lower.includes('notinitialized')) {
    return 'The pool is not initialized for deposits right now.'
  }
  if (lower.includes('zeroamount') || lower.includes('zero amount')) {
    return 'Deposit amount must be greater than zero.'
  }
  if (lower.includes('chain') && (lower.includes('mismatch') || lower.includes('wrong') || lower.includes('unsupported'))) {
    return 'Wrong network: switch your wallet to Arc Testnet and try again.'
  }
  const firstLine = message.split('\n')[0] ?? 'Transaction failed.'
  return firstLine.length > 180 ? `${firstLine.slice(0, 177)}…` : firstLine || 'Transaction failed.'
}
