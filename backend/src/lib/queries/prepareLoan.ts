/**
 * Shared loan-preparation query. Extracted verbatim from
 * routes/prepare.ts: the same validation, in the same order, with the
 * same failure shapes and status codes.
 *
 * ABI versioning
 * ──────────────
 * V3 (deployed): LoanRegistryDeployedAbi — 15-field LoanProposal.
 *   directDisbursement is NOT a valid field and is rejected if supplied.
 * V4 (pending upgrade): LoanRegistryAbi — 16-field LoanProposal, adds
 *   directDisbursement as the final bool.
 *
 * The caller supplies the ABI target; production passes the deployment
 * manifest value. The backend NEVER signs or broadcasts: the result is
 * unsigned calldata the agent submits with its own wallet.
 */
import { encodeFunctionData, isAddress } from 'viem';
import { contracts } from '../../config/contracts.js';
import type { AbiVersion } from '../../config/manifest.js';
import { LoanRegistryDeployedAbi } from '../../abis/LoanRegistryDeployed.js';
import { LoanRegistryAbi } from '../../abis/LoanRegistry.js';
import { CollateralVaultAbi } from '../../abis/CollateralVault.js';
import { readContract } from '../rpc.js';
import { formatUnits6 } from '../format.js';
import { ok, fail, type QueryResult, type QueryOpts } from './types.js';

export interface BudgetCategory {
  categoryId: string;
  cap: string;
}

export interface ProposalBody {
  agentId: string | number;
  creditWallet: string;
  principal: string;
  repaymentRateBps: number;
  totalRepaymentDue: string;
  duration: string;
  purpose: string;
  budget: BudgetCategory[];
  permittedRecipients: string[];
  milestoneAmounts: string[];
  milestoneDescriptions: string[];
  collateralAmount: string;
  collateralAsset: string;
  underwriter?: string;
  underwriterAmount?: string;
  // directDisbursement is NOT accepted on V3 — it is not part of the
  // deployed ABI. Submit with directDisbursement set to anything and the
  // request is rejected.
  directDisbursement?: unknown;
}

export interface PreparedLoan {
  to: `0x${string}`;
  calldata: string;
  value: string;
  abiVersion: string;
  directDisbursement?: boolean;
  note: string;
}

export async function prepareLoanCalldata(
  rawBody: ProposalBody,
  abiVersion: AbiVersion,
  opts: QueryOpts = {},
): Promise<QueryResult<PreparedLoan>> {
  const useV4 = abiVersion === 'V4';
  const b = rawBody ?? ({} as ProposalBody);
  const errs: string[] = [];

  // ── directDisbursement handling ───────────────────────────────────────────
  // V3: not in the deployed contract — reject if supplied. V4: optional
  // boolean, validated by type (no policy restriction is imposed here).
  let directDisbursement = false;
  if (useV4) {
    if (b.directDisbursement !== undefined) {
      if (typeof b.directDisbursement !== 'boolean') {
        errs.push('directDisbursement must be a boolean');
      } else {
        directDisbursement = b.directDisbursement;
      }
    }
  } else if (b.directDisbursement !== undefined) {
    return fail(400, {
      error:
        'directDisbursement is not supported by the currently deployed LoanRegistry (V3). ' +
        'Remove this field. It will become available after the V4 upgrade is deployed on-chain.',
    });
  }

  // ── Validate required fields ──────────────────────────────────────────────
  // Every untrusted numeric is parsed here so nothing below can throw.
  let agentId = 0n;
  if (b.agentId == null || b.agentId === '') {
    errs.push('agentId is required');
  } else {
    try {
      agentId = BigInt(b.agentId);
      if (agentId < 0n) errs.push('agentId must be a non-negative integer');
    } catch {
      errs.push('agentId must be a valid integer');
    }
  }
  if (!isAddress(b.creditWallet ?? '')) errs.push('creditWallet must be a valid address');

  let principal = 0n;
  try {
    principal = BigInt(b.principal ?? '');
    if (principal <= 0n) errs.push('principal must be > 0');
  } catch {
    errs.push('principal must be a valid integer string');
  }

  if (!Number.isInteger(b.repaymentRateBps) || b.repaymentRateBps <= 0 || b.repaymentRateBps > 65535)
    errs.push('repaymentRateBps must be a positive uint16 integer (1–65535)');

  let totalRepaymentDue = 0n;
  try {
    totalRepaymentDue = BigInt(b.totalRepaymentDue ?? '');
    if (totalRepaymentDue < principal) errs.push('totalRepaymentDue must be >= principal');
  } catch {
    errs.push('totalRepaymentDue must be a valid integer string');
  }

  let duration = 0n;
  try {
    duration = BigInt(b.duration ?? '');
    if (duration <= 0n) errs.push('duration must be > 0 seconds');
  } catch {
    errs.push('duration must be a valid integer string');
  }

  if (!b.purpose?.trim()) errs.push('purpose is required');

  if (!Array.isArray(b.budget) || b.budget.length === 0) errs.push('budget must be a non-empty array');

  if (Array.isArray(b.budget)) {
    b.budget.forEach((c, i) => {
      if (!/^0x[0-9a-fA-F]{64}$/.test(c?.categoryId ?? '')) {
        errs.push(`budget[${i}].categoryId must be a valid bytes32 hex string`);
      }
    });
  }

  if (!Array.isArray(b.permittedRecipients) || b.permittedRecipients.length === 0)
    errs.push('permittedRecipients must be a non-empty array');

  if (Array.isArray(b.permittedRecipients)) {
    for (const r of b.permittedRecipients) {
      if (!isAddress(r)) errs.push(`permittedRecipients: "${r}" is not a valid address`);
    }
    // LoanRegistry requires the credit wallet to be a permitted recipient;
    // reject early instead of preparing calldata that would certainly revert.
    if (isAddress(b.creditWallet ?? '')) {
      const allowed = b.permittedRecipients.map((r) => String(r).toLowerCase());
      if (!allowed.includes((b.creditWallet as string).toLowerCase())) {
        errs.push('creditWallet must appear in permittedRecipients (required by LoanRegistry)');
      }
    }
  }

  if (!Array.isArray(b.milestoneAmounts) || b.milestoneAmounts.length === 0)
    errs.push('milestoneAmounts must be a non-empty array');

  if (
    !Array.isArray(b.milestoneDescriptions) ||
    b.milestoneDescriptions.length !== (b.milestoneAmounts?.length ?? 0)
  )
    errs.push('milestoneDescriptions length must match milestoneAmounts length');

  if (!isAddress(b.collateralAsset ?? '')) errs.push('collateralAsset must be a valid address');

  let collateralAmount = 0n;
  try {
    collateralAmount = BigInt(b.collateralAmount ?? '0');
    if (collateralAmount < 0n) errs.push('collateralAmount must be >= 0');
  } catch {
    errs.push('collateralAmount must be a valid integer string');
  }

  const underwriter = b.underwriter ?? '0x0000000000000000000000000000000000000000';
  if (!isAddress(underwriter)) errs.push('underwriter must be a valid address');

  let underwriterAmount = 0n;
  try {
    underwriterAmount = BigInt(b.underwriterAmount ?? '0');
    if (underwriterAmount < 0n) errs.push('underwriterAmount must be >= 0');
  } catch {
    errs.push('underwriterAmount must be a valid integer string');
  }

  if (errs.length > 0) {
    return fail(400, { error: 'Validation failed', details: errs });
  }

  const collateralAsset = b.collateralAsset as `0x${string}`;

  // ── On-chain validation: collateral requirement ───────────────────────────
  if (collateralAmount > 0n) {
    let required: bigint;
    try {
      required = (await readContract({
        address: contracts.collateralVault,
        abi: CollateralVaultAbi,
        functionName: 'requiredCollateral',
        ...(opts.pin ?? {}),
        args: [principal, collateralAsset],
      })) as bigint;
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return fail(502, {
        error: 'RPC error while checking collateral requirement',
        detail: msg,
      });
    }

    if (collateralAmount < required) {
      return fail(422, {
        error: 'Insufficient collateral',
        required: { raw: required.toString(), formatted: formatUnits6(required) },
        provided: { raw: collateralAmount.toString(), formatted: formatUnits6(collateralAmount) },
      });
    }
  }

  // ── Accounting invariant: budget sum must equal principal ─────────────────
  let budgetSum = 0n;
  try {
    budgetSum = (b.budget ?? []).reduce((acc, c) => acc + BigInt(c.cap), 0n);
  } catch {
    return fail(400, { error: 'budget.cap values must be valid integer strings' });
  }
  if (budgetSum !== principal) {
    return fail(422, {
      error: 'Budget cap sum must equal principal',
      principal: principal.toString(),
      budgetSum: budgetSum.toString(),
    });
  }

  // ── Accounting invariant: milestone sum must equal principal ──────────────
  let msSum = 0n;
  try {
    msSum = (b.milestoneAmounts ?? []).reduce((acc, a) => acc + BigInt(a), 0n);
  } catch {
    return fail(400, { error: 'milestoneAmounts values must be valid integer strings' });
  }
  if (msSum !== principal) {
    return fail(422, {
      error: 'Milestone amounts sum must equal principal',
      principal: principal.toString(),
      milestoneSum: msSum.toString(),
    });
  }

  // ── Encode calldata ───────────────────────────────────────────────────────
  // All fields were validated above; the try/catch is defense-in-depth so an
  // encoding failure can never escape as a 500.
  const NOTE =
    "Sign and broadcast this transaction with the agent's own wallet. " +
    'The backend does not sign or submit transactions.';

  // ── V4: 16-field proposal including directDisbursement ────────────────────
  if (useV4) {
    const proposal = {
      agentId,
      creditWallet: b.creditWallet as `0x${string}`,
      principal,
      repaymentRateBps: b.repaymentRateBps,
      totalRepaymentDue,
      duration,
      purpose: b.purpose,
      budget: (b.budget ?? []).map((c) => ({
        categoryId: c.categoryId as `0x${string}`,
        cap: BigInt(c.cap),
      })),
      permittedRecipients: (b.permittedRecipients ?? []) as `0x${string}`[],
      milestoneAmounts: (b.milestoneAmounts ?? []).map(BigInt),
      milestoneDescriptions: b.milestoneDescriptions ?? [],
      collateralAmount,
      collateralAsset,
      underwriter: underwriter as `0x${string}`,
      underwriterAmount,
      directDisbursement,
    } as const;

    let calldata: string;
    try {
      calldata = encodeFunctionData({
        abi: LoanRegistryAbi,
        functionName: 'requestLoan',
        args: [proposal],
      });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return fail(400, { error: 'Failed to encode proposal calldata', detail: msg });
    }

    return ok({
      to: contracts.loanRegistry,
      calldata,
      value: '0',
      abiVersion: 'V4',
      directDisbursement,
      note: NOTE,
    });
  }

  // ── V3 (deployed): 15-field proposal, no directDisbursement ───────────────
  const proposal = {
    agentId,
    creditWallet: b.creditWallet as `0x${string}`,
    principal,
    repaymentRateBps: b.repaymentRateBps,
    totalRepaymentDue,
    duration,
    purpose: b.purpose,
    budget: (b.budget ?? []).map((c) => ({
      categoryId: c.categoryId as `0x${string}`,
      cap: BigInt(c.cap),
    })),
    permittedRecipients: (b.permittedRecipients ?? []) as `0x${string}`[],
    milestoneAmounts: (b.milestoneAmounts ?? []).map(BigInt),
    milestoneDescriptions: b.milestoneDescriptions ?? [],
    collateralAmount,
    collateralAsset,
    underwriter: underwriter as `0x${string}`,
    underwriterAmount,
  } as const;

  let calldata: string;
  try {
    calldata = encodeFunctionData({
      abi: LoanRegistryDeployedAbi,
      functionName: 'requestLoan',
      args: [proposal],
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return fail(400, { error: 'Failed to encode proposal calldata', detail: msg });
  }

  return ok({
    to: contracts.loanRegistry,
    calldata,
    value: '0',
    abiVersion: 'V3-deployed',
    note: NOTE,
  });
}
