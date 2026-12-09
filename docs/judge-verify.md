# Judge Guide: Borrower Verification

Valen proves that a Concordium identity stands behind an Arc wallet and
that the wallet is a registered, authorized Valen agent — all from live
testnet reads you can inspect yourself. This is **testnet protocol
identity verification, not KYC**: it says nothing about any real-world
person.

## 1. Open the console

Go to `https://valen-frontend.onrender.com/verify` (Verify in the sidebar). No wallet connection needed.

## 2. Verify the registered borrower

Press **Registered borrower** (pre-filled), then **Verify borrower**.
Expect, within ~25 seconds:

- `IDENTITY VERIFIED — BORROWING PERMITTED.`
- Seven PASS rows, Agent ID `1`, ERC-8004 token ID `1574`, and the
  finalized Arc + Concordium block numbers the evidence was read at.

## 3. Test an invalid identity

Press **Unregistered test identity**, then verify. This is a validly
formatted but never-registered keypair. Expect:

- `IDENTITY VERIFICATION FAILED — BORROWING NOT PERMITTED.`
- CIS-8 binding FAIL (no binding exists) and registry FAIL (id 0).

You can also paste any 0x wallet with any well-formed key. A wallet/key
mismatch fails at key derivation; garbage input is rejected before any
chain read. Nothing here signs, submits, or alters anything on-chain,
and the registered identity is never modified.

## 4. What each check means

| Check | Meaning |
|---|---|
| Valen Agent Registry | Wallet maps to a registered agent id |
| Wallet authorization | Wallet is authorized for its agent |
| Concordium CIS-8 binding | Key has an Active binding with the expected scheme |
| Concordium CIS-8004 registration | Key reverse-resolves to an agent token |
| ERC-8004 agent record | Record is Active, owner/card-hash/extref consistent |
| Agent Card integrity | Fetched card hash + badge match chain values |
| Cross-chain consistency | Hosted registry reads agree with local verification |

INCONCLUSIVE means "could not be read" (usually a transport blip) —
retry. It is never presented as a pass.

## 5. Inspect the evidence yourself

Expand any row: every observation shows the exact chain response
(`raw`), what was derived from it, the source endpoint, and the
finalized block. Cross-check independently:

- Wallet/agent state: the linked Arc Testnet explorer address pages.
- Agent Card: the linked `raw.githubusercontent.com` file; its SHA-256
  must equal the on-chain metadata hash shown in the B6 row.
- Concordium state: any Concordium testnet gRPC/account viewer against
  the CIS-8 (12801) and CIS-8004 (12802) contracts at the finalized
  block shown — no private access needed.
