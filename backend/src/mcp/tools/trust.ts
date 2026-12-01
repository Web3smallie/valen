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
  // own finalized block numbers; pass it through untouched.
  return { ...(verdict as unknown as Record<string, unknown>) };
}
