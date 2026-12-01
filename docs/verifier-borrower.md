# verifyBorrower (P2a): standalone borrower verification

## Purpose

`verifyBorrower({ wallet, publicKey })` answers one question with
receipts: does a currently-valid Concordium identity stand behind
this exact Arc wallet, is the wallet a registered Valen agent, and
what is its recipient-approval state? It is the borrower analogue of
the service-agent verifier, parametrized by caller input instead of
service pins. Read-only: Concordium invokes, Arc `eth_call`s, and one
HTTPS card fetch. No transactions, no signing, no keys.

## Inputs

- `wallet`: `0x` + 40 hex. All-lower/all-upper pass as-is; mixed-case
  must carry a valid EIP-55 checksum (recomputed by hand).
- `publicKey`: secp256k1 uncompressed, either `04` + 128 hex or bare
  128 hex (`X‖Y`); a `0x` prefix is stripped. Anything else rejects —
  form is decided by length, so double-prefixing is impossible.
- Transports are injected (`ConcordiumTransports`, `ArcReads`,
  optional fetch), which is what makes the suite fully offline.

## Checks (each emits EvidenceRows; fail closed)

- **B1** chain gate: `eth_chainId` must be 5042002. Anything else (or
  an unreadable chain) aborts before any contract read.
- **B2** offline: key is a secp256k1 point and `last20(keccak(X‖Y))`
  equals the wallet (case-insensitive).
- **B3** `ownerOfKey(eip155:5042002, secp256k1-uncompressed, key)`:
  must exist, be Active, scheme `ethereum-personal-sign`, same key
  (x-coordinate compare — the registry echoes compressed form).
  Captures owner account **A**. Absent/inactive is FAIL.
- **B4** `agentByExternalReference(key)` must resolve to token **T**.
  Absent is FAIL.
- **B5** `agentOf(T)`: Active, owner == A, `agent_uri` and
  `metadata_hash` present, extref points at CIS-8 `<12801,0>` with
  this key. Reuses the existing parser (exact 4-trailing-zero-bytes
  policy). Any mismatch is FAIL.
- **B6** fetch `agent_uri` (pinned-URL policy: HTTPS, 40-hex path
  segment, no query/fragment/redirects); SHA-256 of served bytes
  must equal the on-chain hash; the card's badge `tokenAddress`,
  `owner`, and `externalReference.publicKey` must equal the chain
  values (computed for token T, not pinned to 1507).
- **B7** AgentRegistry `0xeC74…0144`: `walletToAgent(wallet)` != 0
  and `isAuthorizedWallet(agentId, wallet)` true. Reports agentId.
- **B8** RecipientRegistry: `isApproved` + `recipients()` label and
  category, **informational only** — never PASS/FAIL on its own and
  excluded from the verdict.
- **B9** re-reads `agentOf(T)` at the same finalized block; any
  change is FAIL.

Transport failures yield INCONCLUSIVE (fail-closed overall);
semantic mismatches yield FAIL. Concordium reads pin to the last
finalized block, Arc reads to finalized; both heights are recorded.

## Verdict structure

Three parts: `identity` (B1–B6, B9), `valenAgent` (B7),
`recipientApproval` (B8, informational).
`verifiedBorrower = identity AND valenAgent`, plus operator account
A, token T, card hash, both block numbers, and the limits block.
Chain/card strings (recipient labels) are `{value, untrusted: true}`,
capped at 200 chars, never interpolated into narrative text.

## Limits (printed every run)

Testnet identity is not KYC; point-in-time reads trusted without
proofs; owner/approval status says nothing about creditworthiness;
recipient approval is an owner decision.

## Usage

```
npm run verify:borrower -- --wallet 0x... --key 04... [--json]
```

Exit 0 iff `verifiedBorrower` is true (usage errors exit 2). Built
with the existing tsc into gitignored `verifier/dist/` (Node 20
runtime; built-in type-stripping would need Node 22.6+, so tsc was
chosen). One package.json script + one `.gitignore` line were added;
no other existing file was modified.

## Test results

`vitest run test/borrower.test.ts`: **40 passed, 0 failed** — happy
path from captured live reads (wallet `0x786d…921E`, token 1574);
16 P2a negatives (derivation, curve, binding, owner mismatch,
revoked, extref key, hash, badge, URL policy, unregistered,
unauthorized, chain gate, transport, TOCTOU, approval
non-contribution, Valen-deployer identity-PASS/valenAgent-FAIL
split); 9 P2b negatives (inactive binding, wrong scheme, wrong
extref contract, malformed extref key, missing/non-array
extensions, non-JSON card, oversize card, malformed recipients
record); 1 wiring test asserting recorded stub calls; 7 fixed-seed
fuzz targets; plus input-codec and zero-record unit tests. Full
suite: **128 passed, 4 live-gated skipped.**

Informational B8 rows are labelled INCONCLUSIVE by design: the
verdict reflects knowledge state (observed but non-decisive), and
B8 outcomes are never aggregated, so they cannot affect
verifiedBorrower either way.

Live trial (read-only): borrower → `verifiedBorrower: true`
(operator `4Umd…1Ls`, token 1574, agentId 1); unbound-generator
control → FAIL at B3 as specified. Note: this sandbox blocks Node
DNS, so the trial used an injected curl-backed fetch; the CLI
itself uses global fetch and fails closed (exit 1) here.

## What was NOT done

No MCP server; no backend changes; no wallet→key registry (the
caller supplies the key, validated on-curve + derived);
no approval-state writes; no service-pinned values reused for
borrower identity; no commits or pushes.
