# P1c — Borrower CIS-8 Registration Record (Concordium Testnet)

The borrower `registerExternalKey` transaction was submitted and
finalized. This file records the public evidence. No credentials,
private keys, or signatures are stored here.

## Transaction

- Hash: `a9bb4fa9c6bf3a291d0f9f5a3c4d283b1941cc619d021734abff592693bf6748`
- Finalized block hash: `129a8b6088fc4dd4b4ecb0be0c8038982d5e7ff0dac373bb4d6ca5b0eeef42f0`
- Sender (invoker): `4Umdpy5fZUi3JQr21GUS4tap1AThci6z9n6gbsRYrtxzE8q1Ls` (borrower)
- Contract: `<12801,0>`, entrypoint `CIS-8.registerExternalKey`
- Parameter: the P1b 212-byte borrower parameter, byte-identical
  (verified before submission; not reprinted here)
- Energy limit 29426; actual energy used 2222; cost 18886207
  microCCD (~18.89 CCD)
- Nonce 1 → 2; borrower balance 20000 → ~19981.11 CCD
- Result: success (`Updated` event, no failure)

## Post-registration verification (finalized 51421435)

- `ownerOfKey` (borrower key, `eip155:5042002`): found, owner
  `ca247a0d…adfe95` (borrower), scheme `ethereum-personal-sign`,
  status Active. Echo is 33-byte compressed (`030cc033…`) with the
  matching x-coordinate — the same registry normalization observed
  on Valen's binding.
- `ownerOfKey` (borrower key, `eip155:1`): absent (no conflict).
- Valen service binding unchanged: Active, owner `b376…fea`,
  extref still resolves to token 1507. Service nonce/balance
  untouched (4 / 19929 CCD).

## Submission method note

`concordium-client transaction submit` was tried first and failed
twice without submitting anything: (1) it requires the JSON key
`expiryTime`, contrary to its own `--help` (which shows `expiry`) —
the envelope was corrected to `expiryTime` plus `signer`, values
identical, original preserved at
`/tmp/borrower-registerExternalKey-signed.orig.json`; (2) the
client cannot reach gRPC from the signing sandbox. Submission was
therefore performed via the SDK transport (`sendTransaction` on a
finalized object rebuilt from the file's exact values, with energy
recomputed and asserted equal to the signed value 29426). Nonce and
expiry were re-verified fresh immediately before send.

## What this does and does not prove

- Proves: the borrower Concordium account now owns an Active CIS-8
  binding for the borrower Arc key under `eip155:5042002`.
- Does not prove: real-world identity, creditworthiness, or anything
  about CIS-8004 (borrower agent registration is a separate,
  unauthorized phase).
