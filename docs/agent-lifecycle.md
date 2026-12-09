# `agent:lifecycle` — unified borrowing lifecycle

One command drives the complete journey — Concordium identity
verification, trust assessment, credit decision, loan request, pool
funding, milestone release, repayment, and pool reconciliation — by
coordinating the existing worker assessment and loan-completion
implementations (not by shelling out to separate scripts).

## Command

From `backend/`:

```sh
npm run agent:lifecycle -- --dry-run                  # rehearse: zero broadcasts
npm run agent:lifecycle                                # live: assessment + request/completion
npm run agent:lifecycle -- --principal-usdc 5          # live with 5 USDC principal (cap: 10)
```

## How a run flows

1. Verifies owner + borrower keys by derived address (never printed).
2. Runs the full assessment (CIS-8 binding, CIS-8004 record, Agent Card,
   cross-chain trust, credit, pool, policy decision).
3. Selects exactly one completion target: a freshly broadcast request,
   or the single existing open loan (never a duplicate request, never
   ambiguous across several).
4. Runs funded completion: preflight, per-step simulation, fund →
   release → approve → repay → reconcile with receipt confirmation and
   idempotent skips.
5. Prints the unified 14-point report (identity, decision, credit,
   transactions, balances, KI-1 discrepancy, credit record).

## Safety properties

- Live requests require the policy engine to pass AND zero open loans
  (direct enumeration, fail-closed on capped reads).
- Every broadcast is simulated first; every step re-reads state, waits
  for its receipt, and verifies the expected change. Failures stop the
  run with partial progress preserved in the report.
- Reruns are idempotent: completed steps skip via on-chain state, so an
  interrupted run resumes instead of duplicating.
- Dry-run performs assessment plus a completion rehearsal (including
  the funding simulation) with no broadcasts — always rehearse first.
- Owner-only boundaries unchanged: funding/attestation use the owner
  key exactly as `loan:complete` does; the borrower key only signs
  borrower operations against the allowlisted targets.
