/**
 * valen_prepare_loan: validate a loan proposal and return UNSIGNED
 * calldata the caller signs and submits itself. Never signs, never
 * sends. The destination comes from the manifest only; the ABI version
 * comes from the startup self-check (V3 deployed: V4-only fields are
 * rejected). Recipient-approval warnings are advisory: an unapproved
 * credit wallet or recipient would revert with UnapprovedRecipient.
 */
import { z } from 'zod';
import { capUntrustedText } from 'valen-verifier';
import { validateAddress } from '../../lib/format.js';
import type { ProposalBody } from '../../lib/queries/prepareLoan.js';
import { type ToolDeps, ToolError } from './types.js';

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;

/** Shape validation only; all semantic validation stays in the shared query. */
const proposalSchema = z
  .object({
    agentId: z.union([z.string(), z.number()]),
    creditWallet: z.string(),
    principal: z.string(),
    repaymentRateBps: z.number(),
    totalRepaymentDue: z.string(),
    duration: z.string(),
    purpose: z.string(),
    budget: z.array(z.object({ categoryId: z.string(), cap: z.string() }).strict()),
    permittedRecipients: z.array(z.string()),
    milestoneAmounts: z.array(z.string()),
    milestoneDescriptions: z.array(z.string()),
    collateralAmount: z.string(),
    collateralAsset: z.string(),
    underwriter: z.string().optional(),
    underwriterAmount: z.string().optional(),
    directDisbursement: z.unknown().optional(),
  })
  .strict();

export const prepareLoanSchema = z.object({ proposal: proposalSchema }).strict();

export type PrepareLoanArgs = z.infer<typeof prepareLoanSchema>;

export const PREPARE_LOAN_DESCRIPTION =
  'Validate a loan proposal and return UNSIGNED requestLoan calldata for the agent to sign itself. ' +
  'Target and ABI version come from the deployment, never the caller. Never signs or submits.';

/** Upper bound on recipient-approval reads per call (DoS guard). */
export const MAX_RECIPIENT_CHECKS = 32;

export async function handlePrepareLoan(args: PrepareLoanArgs, deps: ToolDeps): Promise<Record<string, unknown>> {
  const block = await deps.finalizedArcBlock().catch(() => null);
  if (block === null) {
    throw new ToolError('rpc_unavailable', 'finalized block unavailable; refusing unpinned reads');
  }
  const pin = { blockNumber: block } as const;
  const prepared = await deps.queries.prepareLoanCalldata(args.proposal as ProposalBody, deps.detectedAbiVersion, {
    pin,
  });
  if (!prepared.ok) {
    throw new ToolError(
      prepared.status === 502 ? 'rpc_unavailable' : 'invalid_input',
      JSON.stringify(prepared.body).slice(0, 1000),
    );
  }

  const warnings: string[] = [];
  const proposal = args.proposal;
  try {
    const wallets = new Set<string>();
    if (typeof proposal.creditWallet === 'string' && ADDRESS_RE.test(proposal.creditWallet)) {
      wallets.add(proposal.creditWallet.toLowerCase());
    }
    if (Array.isArray(proposal.permittedRecipients)) {
      for (const recipient of proposal.permittedRecipients) {
        if (typeof recipient === 'string' && ADDRESS_RE.test(recipient)) {
          wallets.add(recipient.toLowerCase());
        }
      }
    }
    const checked = [...wallets].slice(0, MAX_RECIPIENT_CHECKS);
    if (wallets.size > checked.length) {
      warnings.push(
        `Recipient-approval check capped at ${MAX_RECIPIENT_CHECKS} wallets; ${wallets.size - checked.length} unchecked.`,
      );
    }
    const approvals = await Promise.all(
      checked.map(async (wallet) => ({
        wallet,
        approved: (await deps.recipientApproval(validateAddress(wallet, 'recipient'), pin)).approved,
      })),
    );
    for (const { wallet, approved } of approvals) {
      if (!approved) {
        warnings.push(
          `Wallet ${wallet} is not an approved recipient; submitting this request would revert with UnapprovedRecipient.`,
        );
      }
    }
  } catch {
    warnings.push('Recipient-approval check unavailable; submitter must verify approvals before signing.');
  }

  const signingNote =
    `Unsigned requestLoan for agent ${String(proposal.agentId ?? '')}: ` +
    `principal ${String(proposal.principal ?? '')} to ${deps.loanRegistryAddress} ` +
    `on chain ${deps.chainId} (value ${prepared.data.value}). ` +
    (warnings.length === 0 ? 'No warnings. ' : `Warnings: ${warnings.join('; ').slice(0, 500)} `) +
    'Human: verify the echo above. Simulate read-only first: ' +
    `cast call --from ${proposal.creditWallet} ${deps.loanRegistryAddress} ${prepared.data.calldata} ` +
    `--rpc-url <ARC_TESTNET_RPC_URL> --chain-id ${deps.chainId}; ` +
    'then sign and submit with your own keystore: ' +
    `cast send ${deps.loanRegistryAddress} ${prepared.data.calldata} ` +
    `--rpc-url <ARC_TESTNET_RPC_URL> --account <KEYSTORE_NAME> --chain-id ${deps.chainId}`;

  return {
    to: deps.loanRegistryAddress,
    calldata: prepared.data.calldata,
    chainId: deps.chainId,
    value: prepared.data.value,
    abiVersion: prepared.data.abiVersion,
    directDisbursement: prepared.data.directDisbursement ?? null,
    echo: {
      agentId: String(proposal.agentId ?? ''),
      creditWallet: proposal.creditWallet,
      principal: proposal.principal,
      repaymentRateBps: proposal.repaymentRateBps,
      totalRepaymentDue: proposal.totalRepaymentDue,
      duration: proposal.duration,
      purpose: capUntrustedText(String(proposal.purpose ?? '')),
      budget: Array.isArray(proposal.budget)
        ? proposal.budget.map((entry) => ({
            categoryId: BYTES32_RE.test(entry?.categoryId ?? '') ? entry.categoryId : null,
            cap: entry?.cap ?? null,
          }))
        : [],
      permittedRecipients: Array.isArray(proposal.permittedRecipients) ? proposal.permittedRecipients : [],
      milestoneAmounts: Array.isArray(proposal.milestoneAmounts) ? proposal.milestoneAmounts : [],
      milestoneDescriptions: Array.isArray(proposal.milestoneDescriptions)
        ? proposal.milestoneDescriptions.map((description) => capUntrustedText(String(description ?? '')))
        : [],
      collateralAmount: proposal.collateralAmount,
      collateralAsset: proposal.collateralAsset,
    },
    warnings,
    note: prepared.data.note,
    signingNote,
    arcBlockNumber: block.toString(),
    arcBlockTag: 'finalized' as const,
  };
}
