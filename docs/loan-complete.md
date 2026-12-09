# `loan:complete` — end-to-end loan lifecycle runner

Drives one existing loan from funding through repayment and pool
reconciliation against the **deployed** Arc Testnet contracts. No
deployments, no upgrades, no new identities.

## Command

From `backend/`:

```sh
npm run loan:complete -- --loan-id 1              # execute the lifecycle
npm run loan:complete -- --loan-id 1 --dry-run    # rehearse: preflight + simulation only
```

## What it does, in order

1. **Preflight (read-only):** chain id 5042002, loan exists and belongs
   to borrower agent 1, all three proxy owners match the deployer,
   pool→vault wiring, loan unexpired, pool idle ≥ principal, pool below
   max active loans, milestone 0 present, borrower USDC ≥ amount due.
   Owner and borrower keys are verified by derived address (never
   printed). Any failure aborts before anything is sent.
2. **Fund:** `LoanVault.fundFromPool(loanId)` as owner → verifies Active.
3. **Release:** `LoanVault.releaseMilestone(loanId, 0)` as owner (pool
   attests for itself) → verifies milestone released + disbursement
   landed in the credit wallet.
4. **Approve:** borrower approves the RevenueRouter for the exact
   remaining due → verifies allowance.
5. **Repay:** borrower `repayLoan(loanId, remaining)` → verifies Repaid.
6. **Reconcile:** `LiquidityPool.reconcileLoan(loanId)` (permissionless)
   → prints the final report including the KI-1 skim discrepancy.

Every broadcast is preceded by an `eth_call` simulation of the exact
payload; a sim revert stops the run with zero gas spent beyond the
(unbroadcast) check. Every step re-reads chain state first and skips
completed work, so rerunning after an interruption never duplicates a
transaction. No step is ever retried blindly: on timeout or failure,
stop, inspect the reported hash/state, fix the cause, rerun.

## Prerequisites

- `backend/.env` holds `DEPLOYER_PRIVATE_KEY` (protocol owner) and
  `BORROWER_PRIVATE_KEY` (agent 1 wallet). Both are verified by
  derivation at startup; wrong keys refuse immediately.
- Borrower wallet funded with the full repayment due plus gas.
- A loan in `Requested` state (or mid-lifecycle for resume). A
  `PendingApproval` loan stops with instructions — `approveLoan` is an
  owner judgment call this command deliberately does not make.

## Scope notes

- Requests only the named loan ID; agent/wallet pins refuse anything else.
- `npx tsx` runs the TypeScript source directly (as with `agent:*`);
  `tsc` build output works identically via `node dist/agent/completeLoan.js`.
- The final report discloses the KI-1 reconciliation skim (reserve share
  counted in reconciled pool assets); see README Operational Notes for the
  verified figures.
