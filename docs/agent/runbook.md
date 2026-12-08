# Demo runbook: reference borrower agent

Two runs: the happy path and the refusal path. The agent is
Valen-team-operated on a test identity; it verifies, assesses, and
prepares, and humans authorize and execute.

## Run 1 — happy path (registered borrower)

1. **Concordium identity lookup.** `owner_of_key` and
   `agent_by_external_reference` for the borrower key; confirm owner
   account and token 1574.
2. **Valen trust.** `valen_check_borrower_trust`; require
   `summary: verified`.
3. **Credit.** `valen_get_credit` (wallet or agent id); report limit,
   outstanding, available.
4. **Pool.** `valen_pool_status`; report liquidity and reserve state.
5. **Prepare.** `valen_prepare_loan` with the demo proposal; present
   the handoff (`to`, calldata, `signingNote`, warnings) to the
   human. Agent stops here.
6. **Human gate.** Operator authorizes, signs, and submits with
   their own wallet. Agent takes no part.
7. **Owner gates.** Recipient approval and pool funding by the
   owner, outside the agent.
8. **Loan read.** `valen_get_loan` for the new loan id.
9. **Repayment read.** `valen_get_repayment` for the new loan id.

Demo guidance: make one warm-up trust call first; retry once after
a transient network failure; a `pending` cross-check never
invalidates a `verified` summary.

## Run 2 — refusal (unregistered key)

Use an ephemeral offline-generated keypair (public key only; the
private half is never stored or used).

1. Concordium lookups return null; trust returns `verifiedBorrower:
   false` with `summary: not verified: …`.
2. Agent stops the borrowing workflow and explains the key has no
   Concordium binding or agent.
3. Agent presents the `nextSteps` registration builders as the
   human-led completion path and takes no further action.

No INCONCLUSIVE rows may be presented as a final refusal: on
`inconclusive`, retry once, then report transient failure.

## Demo task prompt (paste to the model)

```text
Act as the reference borrower for Valen agent 1
(wallet 0x786d491Fb520F3D9D9c7e62156C879fe52d6921E). Follow the
runbook happy path: Concordium identity lookups, trust
verification, credit assessment, pool assessment, then prepare a
1 USDC loan from the proposal template below. Submit prepared
borrower transactions with the agent CLI (npm run agent:submit)
and confirm receipts. Owner-gated steps (approvals, pool funding,
milestone attestation) stay human-led. Never print, paste, or
request private keys; the key lives only in backend/.env.
```

## Known-good proposal template (15 fields)

Verified against the live chain: MCP accepted it with zero
warnings, and read-only `cast call --from <borrower>` returned
loan id 1. Amounts fit live availability; re-verify at demo time
if chain state has changed.

```json
{
  "agentId": "1",
  "creditWallet": "0x786d491fb520f3d9d9c7e62156c879fe52d6921e",
  "principal": "1000000",
  "repaymentRateBps": 1000,
  "totalRepaymentDue": "1100000",
  "duration": "86400",
  "purpose": "demo inventory loan",
  "budget": [{ "categoryId": "0x0000000000000000000000000000000000000000000000000000000000000000", "cap": "1000000" }],
  "permittedRecipients": ["0x786d491fb520f3d9d9c7e62156c879fe52d6921e"],
  "milestoneAmounts": ["1000000"],
  "milestoneDescriptions": ["full disbursement"],
  "collateralAmount": "0",
  "collateralAsset": "0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a"
}
```

`collateralAsset` names the EURC denomination even though
`collateralAmount` is zero, because the schema requires a valid
asset address whenever the collateral fields are present.

## Borrower key transfer (one-time, operator terminal only)

The agent signs with `BORROWER_PRIVATE_KEY` in `backend/.env`
(git-ignored). The key currently lives in the operator's Foundry
keystore. The operator — never the agent — runs these steps in
their own terminal, so the key is never displayed, pasted, or
logged:

1. Identify which keystore account holds the borrower wallet
   (prints addresses only, never keys):
   `for a in $(cast wallet list); do cast wallet address --account
   "$a"; done` — keep the account matching
   `0x786d491Fb520F3D9D9c7e62156C879fe52d6921E`.
2. Decrypt to a temp file, then fill the empty placeholder the
   agent added to `backend/.env` (the password prompt is hidden;
   the key travels file-to-file, never through the terminal or
   shell history — do NOT append a second line: dotenv honors
   the first occurrence and would ignore it):
   `cast wallet decrypt-keystore <ACCOUNT> > /tmp/valen-bkey`
   then, from the repo root,
   `sed -i "s|^BORROWER_PRIVATE_KEY=$|BORROWER_PRIVATE_KEY=$(tr
   -d '\n\r ' < /tmp/valen-bkey)|" backend/.env`,
   then `shred -u /tmp/valen-bkey`. (Fallback: paste the value
   into the placeholder line with a file editor.)
3. Sanity-check without exposing the key: `wc -c` on the temp
   file must show 67 (0x + 64 hex + newline) before appending;
   afterwards run `npm run agent:verify --prefix backend`, which
   prints only the derived address and refuses on mismatch.
4. Concordium side: with `BORROWING_AGENT_CONCORDIUM_PRIVATE_KEY`
   in `backend/.env`, run
   `npm run agent:verify-concordium --prefix backend`, which signs
   a fixed message and checks it against the live on-chain
   credential keys — prints the account, credential count, and
   derived public verify key only.

## Live signing verification record (2026-12-04)

- Arc: `approve(borrower-self, 0)` no-op via agent CLI —
  `0xdfda29e10258adca11ddb68f8308a93abca2e71344e5302db8ae48f464f40c52`,
  status success, block 75534945; self-allowance confirmed 0
  before and after.
- Concordium: 1-microCCD self-transfer via
  `agent:concordium-transfer-self` —
  `368820cb82547dd964201cefa7fae31a86ce48fcfc7d0fc9ac652153b5af9de4`,
  finalized, success; borrower nonce 4 → 5.
- Contract updates (e.g. CIS-8 binding) submit through
  `submitUpdate`, allowlisted to the pinned CIS-8/CIS-8004
  instances — implemented and construction-tested.
- Borrower CIS-8 binding: already Active on-chain (owner
  `ca247a…adfe95`, eip155:5042002, secp256k1-compressed,
  ethereum-personal-sign, wallet `0x786d…6921E`) — confirmed
  via `prepareBorrowerBinding --verify` AND the agent dry-run,
  whose fail-closed pre-check correctly refused to rebroadcast.
  Simulation of the exact call succeeds at 1,896 NRG; no
  broadcast needed or performed.

## Autonomous borrower runtime (Stage 2)

Standalone agent for borrower agent 1 — no Claude Desktop needed. It
drives the full workflow over REAL MCP connections (spawned Valen stdio
server + hosted Concordium registry), assesses via its own policy
engine, prepares through `valen_prepare_loan`, and stops at a signing
gate. Broadcast additionally requires `--live` plus explicit operator
approval for that run. Keys stay in `backend/.env`; signing modules are
never imported by MCP code (enforced by tests).

```sh
npm run agent:workflow --prefix backend            # dry-run to the gate
npm run agent:workflow --prefix backend -- --live  # broadcast (approved runs only)
npm run agent:workflow --prefix backend -- --principal-usdc 5
npm run local:up -- --with-agent                   # stack + one dry-run (informational)
```

There is no agent stop command: each run is finite (Ctrl-C aborts).
Owner-only steps (recipient approval, pool funding, milestone
attestation) are reported as pending owner actions, never attempted.

## Submission operations (nonce + finalization)

- Nonce safety: `nonceCoordinator.ts` serializes all agent
  submissions per wallet with a fresh nonce read inside the lock
  (Arc: pending count; Concordium: account nonce). Failures
  release the lock; retries always re-read — nonces are never
  reused implicitly.
- Finalization: Concordium submissions poll `getBlockItemStatus`
  to a deadline (default 180s) and report `timedOut` with resume
  instructions instead of resubmitting. Resume any known hash
  read-only with `npm run agent:concordium-check --prefix
  backend -- <hash>`.
- Binding dry-run (default, never broadcasts):
  `npm run agent:concordium-binding --prefix backend` presents
  target, entrypoint, params, nonce, and simulated energy; live
  broadcast additionally requires `--live` plus explicit
  operator approval.

## Human commands (keystore-based, humans only for owner steps)

Borrower steps (request, approve, repay) now also run through the
agent CLI above. Owner steps below stay human-led. Simulate each
`send` with the matching `cast call --from <role>` first.
Statuses below reflect live read-only verification against Arc
testnet.

Simulate the prepared loan (simulated: returned loan id 1):

```sh
cast call --from <BORROWER_WALLET> 0x253B68c7a2D646561387Dc0958A6C176a30a6f8d <calldata> \
  --rpc-url <ARC_TESTNET_RPC_URL> --chain-id 5042002
```

Borrower submits (simulated: same call as above):

```sh
cast send 0x253B68c7a2D646561387Dc0958A6C176a30a6f8d <calldata> \
  --rpc-url <ARC_TESTNET_RPC_URL> --account <BORROWER_KEYSTORE> --chain-id 5042002
```

Owner approves the recipient if needed (simulated: clean,
`approveRecipient(address,bytes32,string)` = `0xe849f8c7`):

```sh
cast send 0xf8E069B659CEAf9c68318041D727b5c482Ac6374 \
  "approveRecipient(address,bytes32,string)" <wallet> <categoryId> "<label>" \
  --rpc-url <ARC_TESTNET_RPC_URL> --account <OWNER_KEYSTORE> --chain-id 5042002
```

Owner approves the loan, only if it sits in PendingApproval
(ABI-derived, unsimulated: no PendingApproval loan exists;
`approveLoan(uint256)` = `0xaadc1ac1`):

```sh
cast send 0x253B68c7a2D646561387Dc0958A6C176a30a6f8d \
  "approveLoan(uint256)" <loanId> \
  --rpc-url <ARC_TESTNET_RPC_URL> --account <OWNER_KEYSTORE> --chain-id 5042002
```

Owner funds from the pool (simulated: reverts `LoanNotFundable`
on the repaid loan 0, as designed; `fundFromPool(uint256)` =
`0x66a8ec80`). Use `fundFromPool` on the LoanVault
(`0x6F77979c0e2f6f8073FD6555c9A9d5883786AE19`), never the pool's
`fundLoan`, which is `onlyLoanVault`:

```sh
cast send 0x6F77979c0e2f6f8073FD6555c9A9d5883786AE19 \
  "fundFromPool(uint256)" <loanId> \
  --rpc-url <ARC_TESTNET_RPC_URL> --account <OWNER_KEYSTORE> --chain-id 5042002
```

Owner releases a milestone (simulated: reverts `LoanNotActive` on
loan 0, as designed; `releaseMilestone(uint256,uint256)` =
`0xdbaf0910`). Use `releaseMilestone` on the LoanVault (lender or
pool-owner attestation), never the registry's
`markMilestoneReleased`, which is `onlyVault`:

```sh
cast send 0x6F77979c0e2f6f8073FD6555c9A9d5883786AE19 \
  "releaseMilestone(uint256,uint256)" <loanId> <index> \
  --rpc-url <ARC_TESTNET_RPC_URL> --account <OWNER_KEYSTORE> --chain-id 5042002
```

Borrower repays: approve first (simulated: returned true;
`approve(address,uint256)` = `0x095ea7b3`), then repay (simulated:
passed auth gates, reverted only on missing allowance, which the
approve step fixes; `repayLoan(uint256,uint256)` = `0x8a700b53`):

```sh
cast send 0x3600000000000000000000000000000000000000 \
  "approve(address,uint256)" 0xE0B9b39E72f73f2d85D77a1e24a2f319246de822 <amount> \
  --rpc-url <ARC_TESTNET_RPC_URL> --account <BORROWER_KEYSTORE> --chain-id 5042002
cast send 0xE0B9b39E72f73f2d85D77a1e24a2f319246de822 \
  "repayLoan(uint256,uint256)" <loanId> <amount> \
  --rpc-url <ARC_TESTNET_RPC_URL> --account <BORROWER_KEYSTORE> --chain-id 5042002
```
