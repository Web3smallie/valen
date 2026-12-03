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
1 USDC loan from the proposal template below. Stop after
preparation and present the handoff to the human. Never sign,
submit, or request keys.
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

## Human commands (keystore-based, humans only)

The agent never runs these. Simulate each `send` with the matching
`cast call --from <role>` first. Statuses below reflect live
read-only verification against Arc testnet.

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
