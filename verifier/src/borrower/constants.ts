/**
 * Pinned run constants for borrower verification.
 *
 * Provenance: chain IDs, contract addresses, namespace, key type, scheme
 * and function selectors are protocol/testnet facts (same instances the
 * service verifier pins); the registry addresses are the deployed V3
 * proxies from verifier/pins/arc-testnet.json. Nothing here is
 * borrower-specific: borrower identity (wallet, key, account, token)
 * always comes from live reads or the caller's input, never from pins.
 */
export const BORROWER_RUN = {
  concordium: {
    cis8004Contract: { index: 12802n, subindex: 0n },
    cis8Contract: { index: 12801n, subindex: 0n },
    namespace: 'eip155:5042002',
    keyType: 'secp256k1-uncompressed',
    scheme: 'ethereum-personal-sign',
    /** First 32 hex chars of the testnet genesis hash (CAIP-2 suffix). */
    genesisPrefix: '4221332d34e1694168c2a0c0b3fd0f27',
    badgeExtensionUri: 'https://docs.concordium.com/a2a-extensions/concordium-badge/v1',
  },
  arc: {
    chainId: 5042002,
    agentRegistry: '0xeC74944752Fff0f53Af5b727F288f59435C0144e',
    recipientRegistry: '0xf8E069B659CEAf9c68318041D727b5c482Ac6374',
  },
  selectors: {
    /** walletToAgent(address) */
    walletToAgent: '0xe16abb17',
    /** isAuthorizedWallet(uint256,address) */
    isAuthorizedWallet: '0xefac70fe',
    /** isApproved(address) */
    isApproved: '0x673448dd',
    /** recipients(address) -> (bool,bytes32,string) */
    recipients: '0xeb820312',
  },
} as const;

/** Verdict limits, printed with every run. */
export const BORROWER_LIMITS: readonly string[] = [
  'Testnet identity is not KYC or real-world identity assurance.',
  'This verdict is a point-in-time read trusted without proofs; re-run to refresh.',
  'owner() and approval status say nothing about creditworthiness.',
  'Recipient approval is an owner decision, reported here as information only.',
];

/** Maximum characters kept from any human-meaningful chain/card string. */
export const UNTRUSTED_TEXT_CAP = 200;
