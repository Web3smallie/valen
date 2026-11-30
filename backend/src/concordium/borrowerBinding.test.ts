/**
 * Borrower CIS-8 binding preparation tests (P1a). Fully offline and
 * deterministic: no network, no signing, no key material. The only
 * chain-derived inputs are the committed public artifacts
 * (*.unsigned.json, *.param), read at runtime — no signature bytes are
 * embedded in this file, and none are printed.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CONCORDIUM_TESTNET_POLICY } from './config.js';
import { deriveEvmAddress, type ExternalKeyId } from './cis8.js';
import { ConcordiumError, type EvmAddress } from './types.js';
import {
  VALEN_ARC_OWNER,
  buildCis8CanonicalBytes,
  ethereumPersonalSignDigest,
} from './valenBinding.js';
import {
  BORROWER_ARC_WALLET,
  BORROWER_CANONICAL_MESSAGE_BYTES,
  BORROWER_CIS8_KEY_TYPE,
  BORROWER_CIS8_NAMESPACE,
  BORROWER_CIS8_PROOF_SCHEME,
  BORROWER_CONCORDIUM_ACCOUNT,
  BORROWER_PUBLIC_KEY_UNCOMPRESSED,
  BORROWER_PUBLIC_KEY_XY,
  assertSignatureRecoversToWallet,
  borrowerMessageDigest,
  borrowerMessageDigestViem,
  borrowerWalletFromKey,
  buildBorrowerBindingKeyId,
  buildBorrowerCanonicalBytes,
  buildRegisterExternalKeyParams,
  encodeRegisterExternalKeyParam,
  normalizeBorrowerKey,
  parseBorrowerCanonicalMessage,
  validateBindingSignature,
} from './borrowerBinding.js';

/** Public Valen service account (task §1; used only as a must-reject input). */
const SERVICE_ACCOUNT = '4JnNAPh8mrS2BF2wcaB9Cdp83JscgvXuboxoUnnxesv39kcrCR';

const artifactsDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'artifacts');

interface ServiceParamArtifact {
  readonly namespace: string;
  readonly keyType: string;
  readonly publicKeyHex: string;
  readonly scheme: string;
  readonly signatureHex: string;
  readonly paramHex: string;
}

/** Structurally parse the committed Valen registerExternalKey parameter. */
function readServiceParamArtifact(): ServiceParamArtifact {
  const unsigned = JSON.parse(
    readFileSync(join(artifactsDir, 'cis8-registerExternalKey-4JnN-5042002.unsigned.json'), 'utf8'),
  ) as { payload: { message: string } };
  const paramHex = readFileSync(join(artifactsDir, 'cis8-registerExternalKey-4JnN-5042002.param')).toString('hex');
  expect(unsigned.payload.message).toBe(paramHex);
  expect(paramHex.length).toBe(212 * 2);
  const view = Buffer.from(paramHex, 'hex');
  let offset = 0;
  const takeString = (): string => {
    const length = view.readUInt32LE(offset);
    offset += 4;
    const text = view.subarray(offset, offset + length).toString('utf8');
    offset += length;
    return text;
  };
  const takeBytes = (): string => {
    const length = view.readUInt32LE(offset);
    offset += 4;
    const hex = view.subarray(offset, offset + length).toString('hex');
    offset += length;
    return hex;
  };
  const namespace = takeString();
  const keyType = takeString();
  const publicKeyHex = takeBytes();
  const scheme = takeString();
  const signatureHex = `0x${takeBytes()}`;
  const metadataCount = view.readUInt32LE(offset);
  offset += 4;
  expect(offset).toBe(view.length);
  expect(metadataCount).toBe(0);
  expect(namespace).toBe(BORROWER_CIS8_NAMESPACE);
  expect(keyType).toBe(BORROWER_CIS8_KEY_TYPE);
  expect(publicKeyHex.length).toBe(130);
  expect(scheme).toBe(BORROWER_CIS8_PROOF_SCHEME);
  expect(signatureHex.length).toBe(2 + 130);
  return { namespace, keyType, publicKeyHex, scheme, signatureHex, paramHex };
}

function borrowerKeyId(): ExternalKeyId {
  return buildBorrowerBindingKeyId(`0x${BORROWER_PUBLIC_KEY_XY}`);
}

function borrowerMessage(): string {
  return buildBorrowerCanonicalBytes(BORROWER_CONCORDIUM_ACCOUNT, borrowerKeyId());
}

function serviceMessage(valenKey: ExternalKeyId): string {
  const policy = CONCORDIUM_TESTNET_POLICY;
  return buildCis8CanonicalBytes({
    concordiumAccount: SERVICE_ACCOUNT,
    contractIndex: policy.cis8ContractIndex,
    contractSubindex: policy.cis8ContractSubindex,
    genesisHashHex: policy.genesisHashHex,
    key: valenKey,
  });
}

describe('borrower key normalization (offline)', () => {
  it('accepts the supplied 0x-prefixed X/Y form and adds 04 exactly once', () => {
    expect(normalizeBorrowerKey(`0x${BORROWER_PUBLIC_KEY_XY}`)).toBe(BORROWER_PUBLIC_KEY_UNCOMPRESSED);
    expect(normalizeBorrowerKey(BORROWER_PUBLIC_KEY_XY)).toBe(BORROWER_PUBLIC_KEY_UNCOMPRESSED);
  });

  it('rejects already-prefixed input instead of double-prefixing', () => {
    expect(() => normalizeBorrowerKey(BORROWER_PUBLIC_KEY_UNCOMPRESSED)).toThrow(ConcordiumError);
    expect(() => normalizeBorrowerKey(`0x${BORROWER_PUBLIC_KEY_UNCOMPRESSED}`)).toThrow(/double-prefix/);
  });

  it('rejects malformed keys without silent repair', () => {
    expect(() => normalizeBorrowerKey('0x1234')).toThrow(ConcordiumError);
    expect(() => normalizeBorrowerKey('zz'.padEnd(128, '0'))).toThrow(ConcordiumError);
    expect(() => normalizeBorrowerKey(BORROWER_PUBLIC_KEY_XY.slice(0, 127))).toThrow(ConcordiumError);
  });

  it('rejects X/Y that is not a secp256k1 curve point', () => {
    expect(() => buildBorrowerBindingKeyId('ff'.repeat(64))).toThrow(ConcordiumError);
  });

  it('(6) supplied key derives to the expected borrower wallet', () => {
    expect(deriveEvmAddress(BORROWER_PUBLIC_KEY_UNCOMPRESSED).toLowerCase()).toBe(
      BORROWER_ARC_WALLET.toLowerCase(),
    );
    expect(borrowerWalletFromKey().toLowerCase()).toBe(BORROWER_ARC_WALLET.toLowerCase());
  });
});

describe('borrower canonical message (offline)', () => {
  it('is exactly 255 bytes with the pinned shape', () => {
    const message = borrowerMessage();
    expect(message.length).toBe(BORROWER_CANONICAL_MESSAGE_BYTES * 2);
    expect(message.startsWith(Buffer.from('CIS-8/v1/canonical', 'utf8').toString('hex'))).toBe(true);
  });

  it('parses back to the pinned borrower fields', () => {
    const parsed = parseBorrowerCanonicalMessage(borrowerMessage());
    expect(parsed.byteLength).toBe(255);
    expect(parsed.accountBase58).toBe(BORROWER_CONCORDIUM_ACCOUNT);
    expect(parsed.accountHex).toBe('ca247a0dfe8a57fd07830a85bfba77371e9c5bd1f49c8f2c11d097f438adfe95');
    expect(parsed.contractIndex).toBe(12801n);
    expect(parsed.contractSubindex).toBe(0n);
    expect(parsed.namespace).toBe(BORROWER_CIS8_NAMESPACE);
    expect(parsed.keyType).toBe(BORROWER_CIS8_KEY_TYPE);
    expect(parsed.publicKeyHex).toBe(BORROWER_PUBLIC_KEY_UNCOMPRESSED.toLowerCase());
    expect(parsed.proofScheme).toBe(BORROWER_CIS8_PROOF_SCHEME);
  });

  it('(4) borrower message differs from the Valen service message', () => {
    const artifact = readServiceParamArtifact();
    const valenKey: ExternalKeyId = {
      namespace: artifact.namespace,
      keyType: artifact.keyType,
      publicKeyHex: artifact.publicKeyHex,
    };
    const valen = serviceMessage(valenKey);
    expect(valen.length).toBe(255 * 2);
    expect(borrowerMessage()).not.toBe(valen);
  });

  it('(1) wrong Concordium account is rejected', () => {
    expect(() => buildBorrowerCanonicalBytes(SERVICE_ACCOUNT, borrowerKeyId())).toThrow(
      /refusing Valen service account/,
    );
    const mutated = `${BORROWER_CONCORDIUM_ACCOUNT.slice(0, -1)}X`;
    expect(() => buildBorrowerCanonicalBytes(mutated, borrowerKeyId())).toThrow(ConcordiumError);
  });

  it('(2) wrong public key is rejected', () => {
    const artifact = readServiceParamArtifact();
    const valenXy = artifact.publicKeyHex.slice(2);
    expect(() => buildBorrowerBindingKeyId(valenXy)).toThrow(ConcordiumError);
  });

  it('(7) incorrect message length is rejected', () => {
    const message = borrowerMessage();
    expect(() => parseBorrowerCanonicalMessage(message.slice(0, -2))).toThrow(/254 bytes/);
    expect(() => parseBorrowerCanonicalMessage(`${message}00`)).toThrow(/256 bytes/);
    expect(() => borrowerMessageDigest(message.slice(0, -2))).toThrow(ConcordiumError);
    expect(() => parseBorrowerCanonicalMessage('0x1234')).toThrow(ConcordiumError);
  });
});

describe('borrower digest independence (offline)', () => {
  it('(5) manual and viem digest implementations agree', () => {
    const message = borrowerMessage();
    const manual = borrowerMessageDigest(message);
    const independent = borrowerMessageDigestViem(message);
    expect(manual).toBe(independent);
    expect(manual).toBe(ethereumPersonalSignDigest(message));
    expect(manual.length).toBe(2 + 64);
  });
});

describe('borrower parameter builder (offline)', () => {
  it('encoding matches the committed Valen parameter byte-for-byte', () => {
    const artifact = readServiceParamArtifact();
    const rebuilt = encodeRegisterExternalKeyParam(
      { namespace: artifact.namespace, keyType: artifact.keyType, publicKeyHex: artifact.publicKeyHex },
      artifact.scheme,
      artifact.signatureHex,
    );
    expect(rebuilt).toBe(artifact.paramHex);
  });

  it('borrower builder pins account, key, and shape', () => {
    const artifact = readServiceParamArtifact();
    const params = buildRegisterExternalKeyParams({
      signatureHex: artifact.signatureHex,
      account: BORROWER_CONCORDIUM_ACCOUNT,
      key: borrowerKeyId(),
    });
    expect(params.byteLength).toBe(212);
    expect(params.paramHex.length).toBe(212 * 2);
  });

  it('(8) malformed signatures are rejected', () => {
    const build = (signatureHex: string): void => {
      buildRegisterExternalKeyParams({
        signatureHex,
        account: BORROWER_CONCORDIUM_ACCOUNT,
        key: borrowerKeyId(),
      });
    };
    expect(() => build('0x1234')).toThrow(ConcordiumError);
    expect(() => build(`0x${'ab'.repeat(64)}`)).toThrow(ConcordiumError);
    expect(() => build(`${'ab'.repeat(64)}1b`)).toThrow(ConcordiumError);
    expect(() => build(`0x${'ab'.repeat(64)}1a`)).toThrow(/recovery value/);
    expect(() => build(`0x${'ab'.repeat(64)}00`)).toThrow(/recovery value/);
    expect(validateBindingSignature(`0x${'ab'.repeat(64)}1b`)).toBe(`0x${'ab'.repeat(64)}1b`);
    expect(validateBindingSignature(`0x${'AB'.repeat(64)}1C`)).toBe(`0x${'ab'.repeat(64)}1c`);
  });
});

describe('borrower signature negatives (offline)', () => {
  it('(3) Valen service signature does not authenticate the borrower message', async () => {
    const artifact = readServiceParamArtifact();
    const digest = borrowerMessageDigest(borrowerMessage());
    await expect(
      assertSignatureRecoversToWallet(digest, artifact.signatureHex, BORROWER_ARC_WALLET),
    ).rejects.toThrow('EVM_DERIVATION_MISMATCH');
  });

  it('positive control: Valen signature recovers the Valen owner on the Valen message', async () => {
    const artifact = readServiceParamArtifact();
    const valenDigest = ethereumPersonalSignDigest(
      serviceMessage({
        namespace: artifact.namespace,
        keyType: artifact.keyType,
        publicKeyHex: artifact.publicKeyHex,
      }),
    );
    const recovered = await assertSignatureRecoversToWallet(
      valenDigest,
      artifact.signatureHex,
      VALEN_ARC_OWNER as EvmAddress,
    );
    expect(recovered.toLowerCase()).toBe(VALEN_ARC_OWNER.toLowerCase());
  });

  it('(9) incorrect signature recovery is rejected', async () => {
    const artifact = readServiceParamArtifact();
    const digest = borrowerMessageDigest(borrowerMessage());
    const flippedV = `${artifact.signatureHex.slice(0, -2)}${artifact.signatureHex.endsWith('1b') ? '1c' : '1b'}`;
    await expect(assertSignatureRecoversToWallet(digest, flippedV, BORROWER_ARC_WALLET)).rejects.toThrow(
      'EVM_DERIVATION_MISMATCH',
    );
  });
});
