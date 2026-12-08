/**
 * Borrower CIS-8 binding submission — agent runtime ONLY, never MCP.
 *
 * Orchestrates the exact borrower registerExternalKey flow: the same
 * fail-closed pre-checks as prepareBorrowerBinding (single normal
 * credential, allowlisted IP, no existing binding), canonical bytes
 * plus dual-digest agreement, an Arc personal-sign proof from the
 * borrower key (offline), recovery verification, parameter assembly,
 * and a read-only invokeContract simulation. Dry-run is the DEFAULT:
 * effects are presented without broadcasting; live submission needs
 * explicit `{ live: true }` plus the operator's final confirmation.
 *
 * Public values only in outputs (account, digests, signature, params,
 * hashes). Key material never leaves the signer modules.
 */
import { AccountAddress, ContractAddress, Energy, Parameter, ReceiveName } from "@concordium/web-sdk";
import { CONCORDIUM_TESTNET_POLICY } from "../concordium/config.js";
import { encodeExternalKeyId, parseOwnerOfKeyResponse } from "../concordium/cis8.js";
import { GrpcConcordiumNode } from "../concordium/node.js";
import { ConcordiumError } from "../concordium/types.js";
import {
  BORROWER_ARC_WALLET,
  BORROWER_CIS8_PROOF_SCHEME,
  BORROWER_CONCORDIUM_ACCOUNT,
  BORROWER_PUBLIC_KEY_XY,
  assertSignatureRecoversToWallet,
  borrowerMessageDigest,
  borrowerMessageDigestViem,
  borrowerWalletFromKey,
  buildBorrowerBindingKeyId,
  buildBorrowerCanonicalBytes,
  buildRegisterExternalKeyParams,
} from "../concordium/borrowerBinding.js";
import { signBorrowerArcMessage } from "./borrowerSigner.js";
import {
  getBorrowerGrpcClient,
  getBorrowerNonce,
  submitUpdate,
  type SubmissionReceipt,
} from "./concordiumBorrowerSigner.js";

export interface BindingEffects {
  readonly account: string;
  readonly namespace: string;
  readonly keyType: string;
  readonly proofScheme: string;
  readonly wallet: string;
  readonly canonicalBytes: number;
  readonly digest: string;
  readonly signature: string;
  readonly target: string;
  readonly entrypoint: string;
  readonly paramHex: string;
  readonly paramBytes: number;
  readonly existingBinding: string;
  readonly nonce: string;
  readonly energyUsed: string;
  readonly maxEnergy: string;
  readonly simulation: string;
}

export interface BindingDryRun {
  readonly broadcast: false;
  readonly effects: BindingEffects;
}

export interface BindingBroadcast {
  readonly broadcast: true;
  readonly effects: BindingEffects;
  readonly receipt: SubmissionReceipt;
}

/** Assemble, check, sign (offline), and simulate the binding. Never broadcasts. */
export async function prepareBorrowerBindingEffects(): Promise<BindingEffects> {
  const policy = CONCORDIUM_TESTNET_POLICY;
  const account = BORROWER_CONCORDIUM_ACCOUNT;
  const key = buildBorrowerBindingKeyId(BORROWER_PUBLIC_KEY_XY);
  const node = new GrpcConcordiumNode(policy.grpcHost, policy.grpcPort, policy.grpcSecure);

  const ccdAccount = await node.getAccount(account);
  if (ccdAccount.credentials.length !== 1 || ccdAccount.credentials[0].type !== "normal") {
    throw new ConcordiumError("PROVER_MULTI_CREDENTIAL", "binding account must hold exactly one normal credential");
  }
  if (!policy.idpAllowlist.includes(ccdAccount.credentials[0].ipIdentity)) {
    throw new ConcordiumError(
      "IDP_NOT_ALLOWLISTED",
      `binding account identity provider ${ccdAccount.credentials[0].ipIdentity} is not allowlisted`
    );
  }

  const existing = await node.invokeOwnerOfKey(
    policy.cis8ContractIndex,
    policy.cis8ContractSubindex,
    encodeExternalKeyId(key)
  );
  const parsed = parseOwnerOfKeyResponse(existing);
  if (parsed.found) {
    throw new ConcordiumError(
      "CIS8_OWNER_MISMATCH",
      `key already bound (owner ${parsed.ownerHex}, ${parsed.status}); revoke or displace deliberately, never blindly`
    );
  }

  const canonicalHex = buildBorrowerCanonicalBytes(account, key);
  const digest = borrowerMessageDigest(canonicalHex);
  if (digest !== borrowerMessageDigestViem(canonicalHex)) {
    throw new ConcordiumError("VALEN_BINDING_INPUT_INVALID", "digest implementations disagree (refusing to proceed)");
  }
  if (borrowerWalletFromKey().toLowerCase() !== BORROWER_ARC_WALLET.toLowerCase()) {
    throw new ConcordiumError("EVM_DERIVATION_MISMATCH", "pinned key does not derive to the borrower wallet");
  }

  const signature = await signBorrowerArcMessage(canonicalHex);
  await assertSignatureRecoversToWallet(digest, signature, BORROWER_ARC_WALLET);

  const params = buildRegisterExternalKeyParams({ signatureHex: signature, account, key });
  const client = getBorrowerGrpcClient();
  const simulated = await client.invokeContract({
    contract: ContractAddress.create(policy.cis8ContractIndex, policy.cis8ContractSubindex),
    method: ReceiveName.fromStringUnchecked("CIS-8.registerExternalKey"),
    parameter: Parameter.fromHexString(params.paramHex),
    energy: Energy.create(60000),
    invoker: AccountAddress.fromBase58(account),
  });
  if (simulated.tag !== "success") {
    const reason =
      simulated.tag === "failure" ? String((simulated as { reason?: unknown }).reason ?? "unknown") : "no result";
    throw new ConcordiumError("NODE_ERROR", `binding simulation rejected: ${reason.slice(0, 300)}`);
  }
  const usedEnergy = (simulated.usedEnergy as { value: bigint }).value;
  const maxEnergy = usedEnergy + 5000n;
  const nonce = await getBorrowerNonce(client);

  return {
    account,
    namespace: key.namespace,
    keyType: key.keyType,
    proofScheme: BORROWER_CIS8_PROOF_SCHEME,
    wallet: BORROWER_ARC_WALLET,
    canonicalBytes: canonicalHex.length / 2,
    digest,
    signature,
    target: `${policy.cis8ContractIndex}/${policy.cis8ContractSubindex}`,
    entrypoint: "CIS-8.registerExternalKey",
    paramHex: params.paramHex,
    paramBytes: params.byteLength,
    existingBinding: "none (clean slate)",
    nonce: nonce.toString(),
    energyUsed: usedEnergy.toString(),
    maxEnergy: maxEnergy.toString(),
    simulation: "success",
  };
}

export interface BindingSubmitOptions {
  /** Default false: present effects without broadcasting. */
  readonly live?: boolean;
  readonly timeoutMs?: number;
}

/**
 * Dry-run by default. Live broadcast requires explicit `{ live: true }`
 * AND the operator's final confirmation — the CLI passes live only with
 * an explicit --live flag.
 */
export async function submitBorrowerBinding(
  options: BindingSubmitOptions = {}
): Promise<BindingDryRun | BindingBroadcast> {
  const effects = await prepareBorrowerBindingEffects();
  if (options.live !== true) {
    return { broadcast: false, effects };
  }
  const receipt = await submitUpdate(
    {
      contractIndex: CONCORDIUM_TESTNET_POLICY.cis8ContractIndex,
      contractSubindex: CONCORDIUM_TESTNET_POLICY.cis8ContractSubindex,
      receiveName: "CIS-8.registerExternalKey",
      messageHex: effects.paramHex,
      maxEnergy: Number(effects.maxEnergy),
    },
    undefined,
    options.timeoutMs
  );
  return { broadcast: true, effects, receipt };
}
