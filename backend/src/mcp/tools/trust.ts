/**
 * valen_check_borrower_trust: full borrower-trust verdict for one
 * wallet + public key, including the hosted Concordium cross-check and
 * registration nextSteps. Thin pass-through over the Phase 3 query:
 * local verification stays authoritative, hosted data stays evidence.
 */
import { z } from 'zod';
import { type ToolDeps } from './types.js';

export const checkBorrowerTrustSchema = z
  .object({
    wallet: z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'wallet must be a 0x address'),
    publicKey: z.string().min(1, 'publicKey is required'),
  })
  .strict();

export type CheckBorrowerTrustArgs = z.infer<typeof checkBorrowerTrustSchema>;

export const CHECK_BORROWER_TRUST_DESCRIPTION =
  'Verify a borrower: Concordium identity, Valen agent registration, informational recipient approval, ' +
  'plus a hosted-Concordium cross-check and registration guidance. Read-only. Local checks authoritative.';

type TrustVerdict = Awaited<ReturnType<ToolDeps['queries']['getBorrowerTrust']>>;

/**
 * Static per-check phrases for the summary. Row text (which may carry
 * chain or card content) never appears in the summary.
 */
const CHECK_SUMMARY: Record<string, string> = {
  'B1-chain-id': 'wrong chain',
  'B2-key-derivation': 'key or wallet invalid',
  'B3-cis8-binding': 'no active CIS-8 binding for this key',
  'B4-reverse-lookup': 'key resolves to no agent',
  'B5-agent-record': 'agent record mismatch or inactive',
  'B6-agent-card': 'agent card hash or badge mismatch',
  'B6-card-badge': 'agent card badge mismatch',
  'B7-agent-registry': 'wallet not a registered authorized agent',
  'B9-toctou': 'on-chain record changed during verification',
};

/**
 * One-line verdict summary derived from check outcomes only.
 * Never changes any verdict: `verified`, `not verified: <check> —
 * <static reason>`, or `inconclusive: <check> could not be read;
 * retry`.
 */
function trustSummary(verdict: TrustVerdict): string {
  if (verdict.verifiedBorrower) {
    return 'verified';
  }
  const checks = [...verdict.identity.checks, ...verdict.valenAgent.checks];
  const failed = checks.find((check) => check.verdict !== 'PASS');
  if (failed === undefined) {
    return 'not verified: incomplete verification';
  }
  if (failed.verdict === 'INCONCLUSIVE') {
    return `inconclusive: ${failed.name} could not be read; retry`;
  }
  const reason = CHECK_SUMMARY[failed.name] ?? 'check failed';
  return `not verified: ${failed.name} — ${reason}`;
}

export async function handleCheckBorrowerTrust(
  args: CheckBorrowerTrustArgs,
  deps: ToolDeps,
): Promise<Record<string, unknown>> {
  const verdict = await deps.queries.getBorrowerTrust(
    { wallet: args.wallet, publicKey: args.publicKey },
    undefined,
    { includeCrossCheck: true },
  );
  // The verdict already marks chain/card text untrusted and carries its
  // own finalized block numbers; pass it through untouched, plus a
  // one-line summary derived from check outcomes (no verdict change).
  return { ...(verdict as unknown as Record<string, unknown>), summary: trustSummary(verdict) };
}
