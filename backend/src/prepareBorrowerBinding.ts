/**
 * Borrower CIS-8 binding preparation (P1a).
 *
 * READ-ONLY: prints the exact binding to create and verifies the
 * result afterwards. This script NEVER signs, submits, or broadcasts —
 * it holds no keys. The borrower key signs the canonical bytes and
 * the borrower Concordium account submits `registerExternalKey`, both
 * as human approval-gated actions in a later, separately authorized
 * phase.
 *
 * Usage (all identity inputs explicit — no fixture defaults):
 *   npx tsx src/prepareBorrowerBinding.ts --account <base58> --pubkey <hex>
 *   npx tsx src/prepareBorrowerBinding.ts --account <base58> --pubkey <hex> --verify
 *
 * Inputs MUST equal the pinned borrower identities in
 * ./concordium/borrowerBinding.ts; anything else (including Valen's
 * service account) rejects. No Arc reads are performed: unlike the
 * Valen service binding, the borrower wallet owns no Valen contracts,
 * so there is nothing to corroborate on Arc — the wallet enters only
 * as re-derived from the pinned key.
 */

import { AccountAddress } from '@concordium/web-sdk';
import { CONCORDIUM_TESTNET_POLICY } from './concordium/config.js';
import { encodeExternalKeyId, parseOwnerOfKeyResponse, verifyBinding } from './concordium/cis8.js';
import { GrpcConcordiumNode } from './concordium/node.js';
import { ConcordiumError } from './concordium/types.js';
import {
  BORROWER_ARC_WALLET,
  BORROWER_CIS8_KEY_TYPE,
  BORROWER_CIS8_NAMESPACE,
  BORROWER_CIS8_PROOF_SCHEME,
  BORROWER_CONCORDIUM_ACCOUNT,
  borrowerMessageDigest,
  borrowerMessageDigestViem,
  borrowerWalletFromKey,
  buildBorrowerBindingKeyId,
  buildBorrowerCanonicalBytes,
} from './concordium/borrowerBinding.js';

const policy = CONCORDIUM_TESTNET_POLICY;
const node = new GrpcConcordiumNode(policy.grpcHost, policy.grpcPort, policy.grpcSecure);

function argValue(args: string[], flag: string): string {
  const index = args.indexOf(flag);
  if (index === -1 || index + 1 >= args.length) {
    console.error(`missing required ${flag} <value> (no defaults; never a fixture value)`);
    process.exit(1);
  }
  return args[index + 1];
}

function formatCcd(microCcd: string): string {
  const micro = BigInt(microCcd);
  const whole = micro / 1000000n;
  const frac = (micro % 1000000n).toString().padStart(6, '0').replace(/0+$/, '') || '0';
  return `${whole}.${frac}`;
}

async function prepare(account: string, pubkey: string): Promise<void> {
  const key = buildBorrowerBindingKeyId(pubkey);
  const ownerHex = Buffer.from(AccountAddress.fromBase58(account).decodedAddress).toString('hex');

  // Fail closed: borrower account must exist with exactly one normal credential.
  const ccdAccount = await node.getAccount(account);
  if (ccdAccount.credentials.length !== 1 || ccdAccount.credentials[0].type !== 'normal') {
    throw new ConcordiumError('PROVER_MULTI_CREDENTIAL', 'binding account must hold exactly one normal credential');
  }
  if (!policy.idpAllowlist.includes(ccdAccount.credentials[0].ipIdentity)) {
    throw new ConcordiumError(
      'IDP_NOT_ALLOWLISTED',
      `binding account identity provider ${ccdAccount.credentials[0].ipIdentity} is not allowlisted`,
    );
  }

  // Fail closed: no active binding may already exist for this key.
  const existing = await node.invokeOwnerOfKey(
    policy.cis8ContractIndex,
    policy.cis8ContractSubindex,
    encodeExternalKeyId(key),
  );
  const parsed = parseOwnerOfKeyResponse(existing);
  if (parsed.found) {
    throw new ConcordiumError(
      'CIS8_OWNER_MISMATCH',
      `key already bound (owner ${parsed.ownerHex}, ${parsed.status}); revoke or displace deliberately, never blindly`,
    );
  }

  const canonicalHex = buildBorrowerCanonicalBytes(account, key);
  const digest = borrowerMessageDigest(canonicalHex);
  const digestViem = borrowerMessageDigestViem(canonicalHex);
  if (digest !== digestViem) {
    throw new ConcordiumError('VALEN_BINDING_INPUT_INVALID', 'digest implementations disagree (refusing to proceed)');
  }
  const derived = borrowerWalletFromKey();
  if (derived.toLowerCase() !== BORROWER_ARC_WALLET.toLowerCase()) {
    throw new ConcordiumError('EVM_DERIVATION_MISMATCH', 'pinned key does not derive to the borrower wallet');
  }

  console.log('Borrower CIS-8 binding — prepare (nothing submitted, nothing signed)\n');
  console.log(`concordium account: ${account}`);
  console.log(`concordium owner:   ${ownerHex}`);
  console.log(`borrower wallet:    ${BORROWER_ARC_WALLET} (re-derived from pinned key)`);
  console.log(`namespace:          ${key.namespace}`);
  console.log(`key type:           ${key.keyType}`);
  console.log(`proof scheme:       ${BORROWER_CIS8_PROOF_SCHEME}`);
  console.log(`existing binding:   none (clean slate)`);
  console.log(`sender standing:    nonce ${ccdAccount.nonce}, ${formatCcd(ccdAccount.microCcd)} CCD, IP ${ccdAccount.credentials[0].ipIdentity}`);
  console.log(`\ncanonical bytes (${canonicalHex.length / 2} bytes, sign exactly these):`);
  console.log(canonicalHex);
  console.log(`\npersonal-sign digest (EIP-191 envelope + keccak):`);
  console.log(digest);
  console.log('\nApproval-gated procedure (human actions, in order):');
  console.log('  1. Approve THIS binding (account + key + namespace above).');
  console.log('  2. Sign the canonical bytes with the borrower key (cast wallet sign, personal_sign).');
  console.log('  3. In a later separately authorized phase: build parameters with');
  console.log('     buildRegisterExternalKeyParams and submit CIS-8 registerExternalKey');
  console.log('     from the borrower Concordium account.');
  console.log('  4. Re-run with --verify to confirm from live chain state.');
}

async function verify(account: string, pubkey: string): Promise<void> {
  const key = buildBorrowerBindingKeyId(pubkey);
  const ownerHex = Buffer.from(AccountAddress.fromBase58(account).decodedAddress).toString('hex');
  const verified = await verifyBinding(
    node,
    policy.cis8ContractIndex,
    policy.cis8ContractSubindex,
    key,
    {
      namespacePattern: /^eip155:5042002$/,
      allowedKeyTypes: [BORROWER_CIS8_KEY_TYPE, 'secp256k1-compressed'],
      allowedProofSchemes: [BORROWER_CIS8_PROOF_SCHEME],
      expectedOwnerHex: ownerHex,
      expectedWallet: BORROWER_ARC_WALLET,
    },
  );
  console.log('Borrower CIS-8 binding CONFIRMED:');
  console.log(`  owner:      ${verified.ownerHex}`);
  console.log(`  namespace:  ${verified.namespace} / ${verified.keyType}`);
  console.log(`  scheme:     ${verified.proofScheme}`);
  console.log(`  wallet:     ${verified.address}`);
}

const args = process.argv.slice(2);
try {
  const account = argValue(args, '--account');
  const pubkey = argValue(args, '--pubkey');
  if (account !== BORROWER_CONCORDIUM_ACCOUNT) {
    throw new ConcordiumError('VALEN_BINDING_INPUT_INVALID', 'borrower script refusing non-borrower account');
  }
  if (args.includes('--verify')) {
    await verify(account, pubkey);
  } else {
    await prepare(account, pubkey);
  }
} catch (error) {
  if (error instanceof ConcordiumError) {
    console.error(`rejected: ${error.message}`);
    process.exit(2);
  }
  throw error;
}
