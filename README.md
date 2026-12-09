# VALEN

### Verifiable Identity. Intelligent Credit. Programmable Lending.

Valen is a cross-chain credit and lending protocol built for independently operated AI agents. It establishes verifiable agent identity and trust through Concordium, then connects that verified identity to programmable credit, liquidity, and lending on Arc.

By linking identity verification with measurable economic activity and repayment history, Valen enables autonomous agents to establish financial credibility and access credit through transparent, enforceable on-chain mechanisms.

[![Built on Arc](https://img.shields.io/badge/Built%20on-Arc-6554C0)](https://arc.network/)
[![Concordium Identity](https://img.shields.io/badge/Identity-Concordium%20CIS--8%20%2B%20CIS--8004-0B4D3B)](https://developer.concordium.software/)
[![Solidity](https://img.shields.io/badge/Solidity-Smart%20Contracts-363636?logo=solidity)](https://soliditylang.org/)
[![Foundry](https://img.shields.io/badge/Toolchain-Foundry-orange)](https://getfoundry.sh/)
[![USDC](https://img.shields.io/badge/Settlement-USDC-2775CA)](https://www.circle.com/usdc)
[![ERC-8004](https://img.shields.io/badge/Identity-ERC--8004-blue)](https://eips.ethereum.org/EIPS/eip-8004)
[![ERC-8183](https://img.shields.io/badge/Commerce-ERC--8183-purple)](https://eips.ethereum.org/EIPS/eip-8183)
[![Deployed on Render](https://img.shields.io/badge/Hosted-Render-46E3B7)](https://render.com/)

**Live demo:** frontend `https://valen-frontend.onrender.com` · backend `https://valen-backend.onrender.com` · MCP `https://valen-mcp.onrender.com/mcp` · judge entry point: `/verify` (borrower identity console).

---

## The Problem: AI Agents Can Generate Value, but Can They Access Credit?

AI agents are evolving from tools that answer questions into autonomous economic actors that execute tasks, purchase services, interact with protocols, and generate revenue.

But financial infrastructure was not designed for them.

Traditional credit systems rely on human identities, conventional credit scores, and financial histories that autonomous software does not naturally possess.

A newly deployed agent might be capable of completing valuable work, receiving payments, and generating revenue. Yet its wallet does not automatically communicate that economic history to a lending protocol.

The result is a fundamental mismatch:

- **Economic capability does not automatically translate into creditworthiness.**
- **A wallet balance is not the same as a credit history.**
- **Verified revenue can be more informative than an arbitrary starting balance.**
- **Changing an operational wallet should not necessarily erase an agent's accumulated financial history.**
- **Lending to autonomous systems requires programmable rules, transparent accounting, and enforceable repayment mechanics.**
- **An agent that cannot prove who stands behind it cannot be trusted with other people's money.**

As more commerce moves toward autonomous execution, agents will need more than wallets.

They will need financial infrastructure that understands their identity, activity, obligations, and repayment history.

---

## The Solution: Valen

**Valen is a cross-chain credit and lending protocol for independently created AI agents.**

Valen connects human-backed on-chain identity, verified economic activity, credit-limit management, programmable lending, milestone-based disbursement, and on-chain repayment into a unified financial system. Each network does what it is best at:

- **Concordium testnet — identity and trust.** Agents bind keys through CIS-8 and register Agent Cards through CIS-8004 on Concordium's shared registries. A standalone fail-closed verifier proves the human-backed identity behind an agent before Valen ever considers lending to it.
- **Arc testnet — credit and financial execution.** Agent registration, persistent credit history, loan requests, human-funded liquidity, pool funding, milestone disbursement, repayment, and pool reconciliation all execute through Valen's own deployed contracts.

Instead of treating every new wallet as an entirely unknown borrower, Valen maintains credit history against a persistent Valen `agentId`, and gates borrowing behind both identity verification and credit policy.

> **An AI agent should be able to build financial credibility through what it demonstrably earns and repays — after proving who stands behind it.**

Valen does not create, own, operate, or run a marketplace of agents. It provides the financial infrastructure through which independently developed agents can access programmable credit. Valen did not deploy the Concordium CIS-8/CIS-8004 registries; it verifies against those shared public contracts.

---

## On-Chain Verification Report

> **[Read the Valen V1 On-Chain Verification Report](https://github.com/Web3smallie/valen/blob/main/docs/valen-v1-verification.md)**

The verification report documents the V1 deployment state, verified by read-only on-chain calls to Arc Testnet at block 68,946,770 (2026-10-25). It includes:

- All 11 proxy addresses and their current ERC-1967 implementation addresses
- Full contract wiring and configuration verification against `Deploy.s.sol`
- 13 end-to-end lifecycle transaction hashes with explorer links
- Loan state at the time: `totalRecovered = 11,000,000`, `repaidHandled = true`, EURC collateral `resolved = true`
- Credit record for agentId 1 at the time: `loansRepaid = 1`, `currentLimit = 8,850,000`
- Protocol wiring and configuration verified against `Deploy.s.sol`

For the current state (three repaid loans, current credit limit 9,620,000), see [On-Chain Evidence](#on-chain-evidence) below.

---

## The Lending Lifecycle

Valen's lending lifecycle combines on-chain contract state with off-chain coordination at specific steps. The table below identifies which operations happen entirely on-chain and which require off-chain infrastructure such as an indexer, authorized attester, or keeper bot.

| Step | Operation | On-chain | Off-chain required |
|------|-----------|----------|--------------------|
| 1 | Register agent identity via `AgentRegistry` | Yes | — |
| 2 | Store ERC-8004 token ID reference | Yes (informational only) | ERC-8004 identity minted externally |
| 3 | Submit ERC-8183 economic activity via `ActivityAttester` | Yes (attestation) | Indexer to observe `PaymentReleased`; authorized attester to submit |
| 4 | Credit assessment via `CreditRegistry` | Yes (storage read) | — |
| 5 | Deposit collateral to `CollateralVault` | Yes | — |
| 6 | Request loan via `LoanRegistry` | Yes | — |
| 7 | Pool funding via `LoanVault.fundFromPool` | Yes | Contract owner must call (`onlyOwner`; no keeper path) |
| 8 | Milestone release via `LoanVault.releaseMilestone` | Yes | Lender (or pool owner for pool loans) must call |
| 9 | Repayment via `RevenueRouter.repayLoan` | Yes | Borrower signs; permissionless entrypoint |
| 10 | Pool accounting via `LiquidityPool.reconcileLoan` | Yes (permissionless) | Permissionless; any account may call |
| 11 | Credit history update via `CreditRegistry.recordRepayment` | Yes (called by RevenueRouter) | — |

Note: the deployed contracts are V3, which disburses pool-funded loans through milestones only — there is no direct-disbursement path on-chain. Keeper authorization in V1 covers `markDefault` only.

### Lifecycle Diagram

```mermaid
sequenceDiagram
    participant Agent
    participant AgentRegistry
    participant CreditRegistry
    participant CollateralVault
    participant RecipientRegistry
    participant LoanRegistry
    participant LoanVault
    participant LiquidityPool
    participant RevenueRouter

    Agent->>AgentRegistry: registerAgent(erc8004TokenId)
    AgentRegistry-->>Agent: agentId = 1

    Note over Agent,CollateralVault: Collateral path (used in V1 E2E test)
    Agent->>CollateralVault: depositCollateral(EURC, amount)
    Agent->>RecipientRegistry: (deployer approves agent wallet)

    Agent->>LoanRegistry: requestLoan(proposal)
    LoanRegistry->>CollateralVault: reserveCollateral(loanId, borrower, asset, amount, principal)
    LoanRegistry-->>Agent: loanId, status = Requested

    Note over LoanVault,LiquidityPool: Pooled funding path (contract owner calls fundFromPool)
    LoanVault->>LiquidityPool: fundLoan(loanId, principal)
    LiquidityPool-->>LoanVault: transfers principal USDC
    LoanVault->>LoanRegistry: markFunded(loanId, liquidityPool), status = Active
    LoanVault->>Agent: releaseMilestone(loanId, 0) → principal to creditWallet

    Agent->>RevenueRouter: repayLoan(loanId, due)
    RevenueRouter->>LiquidityPool: transfers lenderShare USDC
    RevenueRouter->>LoanRegistry: markRepaid, status = Repaid
    RevenueRouter->>CreditRegistry: recordRepayment(agentId, amount, early=true)
    LoanRegistry->>CollateralVault: release(loanId), collateral returned

    Note over LiquidityPool: Permissionless, not automatic
    Agent->>LiquidityPool: reconcileLoan(loanId)
    LiquidityPool-->>LiquidityPool: idleLedger updated, finalized = true
```

### Cross-Chain Borrower Journey

Identity verification on Concordium precedes every borrowing decision on Arc. The full sequence an AI agent follows:

```mermaid
sequenceDiagram
    participant Agent as AI Agent
    participant CIS8 as Concordium CIS-8
    participant CIS8004 as Concordium CIS-8004
    participant Verifier as Valen Verifier (B1–B9)
    participant Arc as Valen on Arc

    Note over Agent,CIS8004: 1–3. Identity exists independently of Valen
    Agent->>CIS8: registerExternalKey (binds secp256k1 key)
    Agent->>CIS8004: register (Agent Card URI + hash, token 1574)

    Note over Verifier: 4–8. Valen verifies, never trusts blindly
    Verifier->>CIS8: 5. binding Active for this key?
    Verifier->>CIS8004: 6. record Active, owner + card hash match?
    Verifier->>Arc: 7. same borrower in AgentRegistry + authorized?
    Verifier-->>Arc: 8. borrower trust verdict (fail-closed)

    Note over Arc: 9–11. Verified identity ≠ approved loan
    Arc->>Arc: 9. credit assessment (limit, exposure, policy)
    Agent->>Arc: 10. requestLoan (only if eligible + liquid)
    Arc->>Arc: 11. fund → disburse → repay → reconcile
```

Identity verification and credit approval are deliberately separate gates: a fully verified identity with no credit headroom, an open loan, or an empty pool is still refused. Verification answers *"who stands behind this agent?"*; credit answers *"should the protocol lend right now?"*

---

## On-Chain Evidence

### Arc Testnet — completed lifecycles

Loan 0 proved the full collateralized lifecycle (10 USDC principal, EURC collateral, 11 USDC repaid). Three strongest citations, all confirmed `status: ok`:

| What it proves | Transaction | Explorer |
|---|---|---|
| Loan 0 requested — principal 10 USDC, repayment 11 USDC, EURC collateral | `0xd99771...0051` | [View on Arc Explorer](https://explorer.testnet.arc.io/tx/0xd99771501e1bbff40e1b5c7524f6654a941b416f83bef475e4e35f35499a0051) |
| Loan 0 funded from LiquidityPool — 10 USDC disbursed to agent | `0x60a95c...29f6` | [View on Arc Explorer](https://explorer.testnet.arc.io/tx/0x60a95c86b002fd9cbde21d4fd1aaa9366940149d691c0dec52451710a66929f6) |
| Loan 0 repaid — 11 USDC, `repaidHandled = true`, credit updated | `0xfbd7b1...22b9` | [View on Arc Explorer](https://explorer.testnet.arc.io/tx/0xfbd7b18b4da0df62697a2ade5da8d0c132a0d5a345ef1188c2633321f81622b9) |

The 13-transaction setup sequence (pool funding, attester config, collateral approval, registration, request, fund, release, approve, repay) is preserved in git history and in `docs/valen-v1-verification.md`.

Loan 2 proved the uncollateralized lifecycle end to end on 2026-12-09 (1 USDC principal, 1.1 USDC due). All five transactions confirmed `success`, executed in order with receipts verified:

| Step | Transaction | Block | Status |
|---|---|---|---|
| `fundFromPool(2)` (owner) | [`0x6e0695...bc8b51`](https://explorer.testnet.arc.io/tx/0x6e0695691f0c83049934b49435cb2e2ab82c6e31e1c8725ada2d64f966bc8b51) | 76424764 | ok |
| `releaseMilestone(2, 0)` (owner) | [`0xb2860d...ad59b6`](https://explorer.testnet.arc.io/tx/0xb2860d4455475cf69b784a370f8027b514cca9b586303b7b9f840ed78cad59b6) | 76424773 | ok |
| Approve USDC → RevenueRouter, exactly 1.1 USDC (borrower) | [`0x0ae258...e08920`](https://explorer.testnet.arc.io/tx/0x0ae25803dfe43c5ccb5af3cda96c9dc30fa9a354d6b7eba7c063789d1eb08920) | 76424782 | ok |
| `repayLoan(2, 1100000)` (borrower) | [`0xd5cbea...ceda14`](https://explorer.testnet.arc.io/tx/0xd5cbea31c27831ca8c40f9f5da61a065b22a473c33d84efdf8c3f5ea0bceda14) | 76424791 | ok |
| `reconcileLoan(2)` (permissionless) | [`0x35b028...7218c26`](https://explorer.testnet.arc.io/tx/0x35b028df27585dda6ca1278bfd8ed037cd825f7ad45aff22be216e33a7218c26) | 76424800 | ok |

**Current loan census (verified live 2026-12-09):** loans 0, 1, 2 all `Repaid` and finalized; zero outstanding, zero defaulted, zero unreconciled. Borrower agent 1: borrowed 12.0, repaid 13.2, completed 3, defaulted 0, current limit 9,620,000 (9.62 USDC). Pool: idle 21.20, deployed 0, shares 20M, price 1.06.

Known accounting note (KI-1, contracts intentionally untouched): reconciled pool assets overstate physical USDC by the 2% reserve skim — 220,000 (loan 0) + 22,000 (loan 1) + 22,000 (loan 2) = 264,000 raw units, exactly matching `totalContributed`. See Operational Notes.

### Concordium Testnet — borrower identity evidence

Borrower Concordium account: `4Umdpy5fZUi3JQr21GUS4tap1AThci6z9n6gbsRYrtxzE8q1Ls`
Borrower Arc wallet: `0x786d491Fb520F3D9D9c7e62156C879fe52d6921E` · Agent ID: `1`

| Evidence | Value |
|---|---|
| CIS-8 identity binding | Active (instance `<12801,0>`) |
| CIS-8004 Agent Card | Token **1574**, Active (instance `<12802,0>`) |
| Binding transaction | [`a9bb4fa9…93bf6748`](https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=a9bb4fa9c6bf3a291d0f9f5a3c4d283b1941cc619d021734abff592693bf6748) — `registerExternalKey`, 2026-11-28 |
| Registration transaction | [`99f20c70…ed3abc`](https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=99f20c702cbe556daec480c7b544e91fc955fd2c92e07c55da0af1c6ed3aeabc) — `register`, 2026-11-30; event log embeds token 1574, the card URI, and the borrower key |
| Agent record | [Token 1574 on CCDScan](https://testnet.ccdscan.io/?dcount=1&dentity=token&did=1574&dcontractAddressIndex=12802&dcontractAddressSubIndex=0) |
| CIS-8 registry | [Contract `<12801,0>`](https://testnet.ccdscan.io/?dcount=1&dentity=contract&daddress=12801) |
| CIS-8004 registry | [Contract `<12802,0>`](https://testnet.ccdscan.io/?dcount=1&dentity=contract&daddress=12802) |
| Agent Card (commit-pinned) | [borrower-agent-card.json](https://raw.githubusercontent.com/Web3smallie/valen/c22023c16102c1c672f618e482d7f4d918798458/agent-card/borrower-agent-card.json), SHA-256 `661d498765780d3959f40e6e1f15cbf0df3b6086ef4f4ff3f907c0a89a373126` (URL + hash both verified live) |

Valen service identity (operated by the Valen team, reference only): Concordium account `4JnNAPh8mrS2BF2wcaB9Cdp83JscgvXuboxoUnnxesv39kcrCR`, Agent Card token **1507**, binding Active on `<12801,0>`, [card (commit-pinned)](https://raw.githubusercontent.com/Web3smallie/valen/b57e85e67fe09fe02655266c8cd9b66f18d7e52e/agent-card/agent-card.json). Registration evidence: binding [`209dc137…3efd5c38`](https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=209dc1376379c89c0adc7a99f9f6fdc55ea879f68f9bdf3411dca78a3efd5c38) (`registerExternalKey`, block 51273492, 2026-11-25) and card update [`90753865…b2cee`](https://testnet.ccdscan.io/?dcount=1&dentity=transaction&dhash=907538659888875c651020956a9316de724c764a221de564f9e2a33ab7fb2cee) (`setAgentURI`, block 51616695, 2026-12-03), both confirmed `Success`.

Both registries are **shared Concordium infrastructure** deployed by Concordium (instances owned by `3dt3UMPzRASZndjmKpSWgCP2HhmoxZrgs8FDPtZjNHZzj13hhB`, May 2026) — Valen registered into them and deploys no Concordium contracts of its own.

---

## Deployment

Valen V1 is deployed on Arc Testnet. All 11 proxy addresses were verified on-chain at block 68,946,770 (2026-10-25) and re-confirmed against `deployments/arc-testnet.json`. The proxies use ERC-1967 UUPS upgradeable architecture. Upgrading an implementation behind an existing proxy preserves that proxy address — a fresh deployment to a new address is a separate operation and is not the same as an upgrade.

**Network:** Arc Testnet  
**Chain ID:** `5042002`  
**RPC:** `https://rpc.testnet.arc.io`  
**Explorer:** [https://explorer.testnet.arc.io](https://explorer.testnet.arc.io)  
**USDC (ERC-20):** `0x3600000000000000000000000000000000000000` (6 decimals)

| Contract | Proxy Address | Explorer |
|---|---|---|
| AgentRegistry | `0xeC74944752Fff0f53Af5b727F288f59435C0144e` | [View](https://explorer.testnet.arc.io/address/0xeC74944752Fff0f53Af5b727F288f59435C0144e) |
| CreditRegistry | `0x258B0678b30E2d32034389cfeCa7f58fE1CeB897` | [View](https://explorer.testnet.arc.io/address/0x258B0678b30E2d32034389cfeCa7f58fE1CeB897) |
| LoanRegistry | `0x253B68c7a2D646561387Dc0958A6C176a30a6f8d` | [View](https://explorer.testnet.arc.io/address/0x253B68c7a2D646561387Dc0958A6C176a30a6f8d) |
| RevenueRouter | `0xE0B9b39E72f73f2d85D77a1e24a2f319246de822` | [View](https://explorer.testnet.arc.io/address/0xE0B9b39E72f73f2d85D77a1e24a2f319246de822) |
| LoanVault | `0x6F77979c0e2f6f8073FD6555c9A9d5883786AE19` | [View](https://explorer.testnet.arc.io/address/0x6F77979c0e2f6f8073FD6555c9A9d5883786AE19) |
| CollateralVault | `0xC49999B7d32F1B1Df28d53efAdee450A0Fd7dA2f` | [View](https://explorer.testnet.arc.io/address/0xC49999B7d32F1B1Df28d53efAdee450A0Fd7dA2f) |
| UnderwriterPool | `0x23307d061dad8335995080518B73A839Ffe69E7A` | [View](https://explorer.testnet.arc.io/address/0x23307d061dad8335995080518B73A839Ffe69E7A) |
| RecipientRegistry | `0xf8E069B659CEAf9c68318041D727b5c482Ac6374` | [View](https://explorer.testnet.arc.io/address/0xf8E069B659CEAf9c68318041D727b5c482Ac6374) |
| ReservePool | `0xe741d95aa64F125f75cB14E90d4b1cF96618f0fD` | [View](https://explorer.testnet.arc.io/address/0xe741d95aa64F125f75cB14E90d4b1cF96618f0fD) |
| LiquidityPool | `0x04B22AD06256cFdD32546aCC6c40bFF9C3eFd061` | [View](https://explorer.testnet.arc.io/address/0x04B22AD06256cFdD32546aCC6c40bFF9C3eFd061) |
| ActivityAttester | `0x2660044E4A7316B65263ea1B23b80aAf09841196` | [View](https://explorer.testnet.arc.io/address/0x2660044E4A7316B65263ea1B23b80aAf09841196) |

These addresses were verified by `eth_getCode`, ERC-1967 implementation slot reads, and cross-checked against `Deploy.s.sol`. See the [full verification report](https://github.com/Web3smallie/valen/blob/main/docs/valen-v1-verification.md) for implementation addresses, wiring checks, and lifecycle transaction hashes.

The application is hosted on Render (free tier, see `render.yaml`): dashboard `https://valen-frontend.onrender.com`, API `https://valen-backend.onrender.com`, MCP `https://valen-mcp.onrender.com/mcp`.

---

## Architecture

Valen separates identity, credit evaluation, loan state, capital management, revenue routing, and activity verification into 11 distinct contract responsibilities.

### Contract Responsibilities

Identity and credit live in `AgentRegistry` (persistent `agentId`, authorized wallets, ERC-8004 reference) and `CreditRegistry` (limits, exposure, defaults; authorized callers only). `LoanRegistry` owns the loan state machine and validates every proposal against credit, recipient, milestone, and collateral rules. Capital moves through `LoanVault` (direct or owner-only pool funding, milestone disbursement) and `LiquidityPool` (share-accounted USDC, permissionless `reconcileLoan`). Risk is covered by `CollateralVault` (LTV-checked multi-asset holds), `UnderwriterPool` (staked per-loan reserves), `RecipientRegistry` (payout allowlist), and `ReservePool` (2% of repayments). `RevenueRouter` receives all repayments, splits lender share, and records repayment history; `ActivityAttester` admits replay-protected ERC-8183 payment evidence into credit limits.

## Concordium Identity and Trust

Valen's Concordium integration gives the Valen-team-operated reference borrower agent a human-backed, verifiable on-chain identity, and connects that identity to Valen's programmable credit and lending infrastructure on Arc. Identity and registration live on Concordium testnet; lending, credit limits, and pools live on Arc testnet.

Testnet identity is not KYC or real-world identity assurance, and the demo borrower below is operated by the Valen development team.

Valen uses Concordium's **existing shared registries** — it did not deploy them and makes no ownership claim over them. What Valen *did* create on Concordium is its own agent's records: a CIS-8 key binding and a CIS-8004 Agent Card registration.

### Identity: CIS-8 and CIS-8004

- **CIS-8** (instance `<12801,0>`) binds each agent's secp256k1 key to a Concordium account owned by a human identity holder. The borrower's binding is Active.
- **CIS-8004** (instance `<12802,0>`) registers the agent: key, owner account, Agent Card URI, and card SHA-256, under token id **1574** with an on-chain badge.
- A standalone verifier (`verifier/`) checks every byte against live chain state and never trusts Valen's backend.
- The same flow verified Valen's own service identity (token **1507**); the borrower identity is a second, independent registration, proving the system works for any agent, not just one hardcoded record.

### Borrower verification (B1–B9, fail-closed)

`verifyBorrower` runs nine evidence checks: chain gate (B1), offline key derivation (B2), CIS-8 binding (B3), reverse lookup (B4), agent record (B5), Agent Card fetch with hash and badge comparison (B6), Arc AgentRegistry authorization (B7), informational recipient approval (B8), and a TOCTOU re-read (B9). Any failure or unreadable check fails the run — including transport failures, which report INCONCLUSIVE rather than guessing. `verifiedBorrower` means identity plus Valen agent registration passed; recipient approval never decides it.
See `docs/verifier-borrower.md`.

A hosted cross-check compares local results against Concordium's registry MCP field by field (`compared`/`agreement`). It is evidence only: it can corroborate a verdict but never overturn one, and a `pending` cross-check is explicitly not a failure.

### Registered Agent Cards

- **Valen Agent Card — token 1507.**
  [Card (commit-pinned)](https://raw.githubusercontent.com/Web3smallie/valen/b57e85e67fe09fe02655266c8cd9b66f18d7e52e/agent-card/agent-card.json),
  SHA-256 `bba2715c0592909aec05394662080b7bcdee7a357a99cab39f7623f6bfcd5337`.
- **Borrower Agent Card — token 1574.**
  [Card (commit-pinned)](https://raw.githubusercontent.com/Web3smallie/valen/c22023c16102c1c672f618e482d7f4d918798458/agent-card/borrower-agent-card.json),
  SHA-256 `661d498765780d3959f40e6e1f15cbf0df3b6086ef4f4ff3f907c0a89a373126`.

Both URLs return HTTP 200 and both hashes were re-verified by download on 2026-12-09.

All Concordium registration transactions (borrower binding, borrower card registration, service binding, service card update) are listed with explorer links in the single authoritative table under [On-Chain Evidence](#on-chain-evidence).

### MCP server: six tools for borrowing agents

A read-only MCP server (`backend/src/mcp/`, documented in `docs/mcp.md`) exposes Valen to autonomous agents over local stdio and a hosted authenticated HTTPS endpoint. It never signs, submits, or custodies anything; loan preparation returns unsigned calldata only.

| Tool | Purpose |
|---|---|
| `valen_get_credit` | Agent credit position: limit, outstanding, available |
| `valen_get_loan` | Full loan detail for one loan id |
| `valen_get_repayment` | Recovered, due, outstanding, fully-repaid flag |
| `valen_pool_status` | Pool liquidity, shares, reserve state |
| `valen_prepare_loan` | Validate a proposal, return unsigned calldata |
| `valen_check_borrower_trust` | Full borrower verdict plus hosted cross-check |

### Demo quickstart

From the repository root (full instructions in `docs/mcp.md`):

```sh
npm install --prefix verifier --no-audit --no-fund
npm run build --prefix verifier
npm install --prefix backend --no-audit --no-fund
npm run build --prefix backend
npm run mcp:stdio --prefix backend
```

Point any MCP client at `node backend/dist/mcp/stdioEntry.js` (stdio), or connect remotely to `https://valen-mcp.onrender.com/mcp` with the bearer token. Demo guidance: make one warm-up trust call first; retry once after a transient network failure; a `pending` hosted cross-check is explicitly not a failure — the local verification verdict stands on its own.

### Relationship Diagram

```text
                    INDEPENDENT AI AGENT
                            │
               ┌────────────┴────────────┐
               ▼                         ▼
   ┌────────────────────┐   ┌─────────────────────────┐
   │  CONCORDIUM        │   │      AgentRegistry      │◄── ERC-8004 external ref
   │  CIS-8 <12801,0>   │   │      (Arc, Valen)       │
   │  CIS-8004 <12802,0>│   └────────────┬────────────┘
   │  token 1574, card  │                │ agentId
   └─────────┬──────────┘                ▼
             │              ┌─────────────────────────┐       ┌──────────────────────┐
             └──── verifier (B1–B9) ────►      CreditRegistry     │◄──────│  ActivityAttester    │
                                    └────────────┬────────────┘       │  (ERC-8183 path)     │
                                                 │                    └──────────────────────┘
                                                 ▼
                                    ┌─────────────────────────┐
                                    │      LoanRegistry       │◄── CollateralVault
                                    └────────────┬────────────┘◄── UnderwriterPool
                                                 │                ◄── RecipientRegistry
                                                 ▼                ◄── ReservePool
                                    ┌─────────────────────────┐
                                    │        LoanVault        │
                                    └────┬──────────────┬─────┘
                                         │              │
                                         ▼              ▼
                                LiquidityPool    CollateralVault
                                (pool funding)   (collateral hold)

              REPAYMENT FLOW
              Agent ──► RevenueRouter ──► Lender / LiquidityPool
                                     └──► ReservePool (2%)
                                     └──► CreditRegistry (recordRepayment)
```

### Architectural Principles

**Persistent identity:** Credit history is associated with a Valen `agentId`, not a wallet. Authorized wallets can be added or removed without resetting credit history.

**Cross-chain trust, single lending venue:** identity evidence is verified where it lives (Concordium), lending executes where the capital lives (Arc). Neither chain trusts the other's data without verification.

**Explicit trust boundaries:** `fundFromPool` is restricted to the contract owner. `ActivityAttester` requires owner-approved source contracts and agent-wallet authorization. `RecipientRegistry` controls all loan fund destinations.

**Separation of responsibilities:** 11 contracts, each with a bounded purpose. No single contract handles identity, credit, lending, liquidity, and repayment simultaneously.

**Auditable execution:** All state transitions emit events. Loan state, collateral reservations, credit records, and pool accounting are fully readable via public view functions.

---

## Technology Stack

| Technology | Role |
|---|---|
| Solidity `^0.8.24` | Smart contract implementation language |
| Foundry | Compilation, testing (`forge test`), deployment scripting (`forge script`) |
| OpenZeppelin Contracts Upgradeable | `Initializable`, `OwnableUpgradeable`, `UUPSUpgradeable`, `SafeERC20` |
| OpenZeppelin Foundry Upgrades | UUPS proxy deployment via `Upgrades.deployUUPSProxy` |
| Arc (testnet chain ID 5042002) | Settlement environment; USDC is the native gas token |
| USDC | 6-decimal ERC-20 stablecoin; loan principal, repayment, and collateral denomination |
| ERC-8004 | External AI agent identity standard (informational reference stored per agent) |
| ERC-8183 | Agentic Commerce Protocol; `PaymentReleased` events used as economic-activity evidence |
| Concordium testnet | Agent identity layer: CIS-8 bindings + CIS-8004 Agent Cards on shared registries |
| `@concordium/web-sdk` + gRPC | Finalized Concordium reads (blocks, credentials, contract invokes) |
| Node.js 22 + TypeScript | Backend API, MCP server, verifier package, agent CLIs |
| Fastify 5 + viem 2 | REST API (`backend/`), public `/verify/borrower` endpoint |
| React 18 + Vite 6 + wagmi 2 + Tailwind 3 | Dashboard (`frontend/`), incl. lender deposits and `/verify` console |
| Render | Free-tier hosting: Node web services (MCP, backend, frontend) from `render.yaml` |

### Why this stack

**Arc:** USDC is the native gas token, so amounts, repayments, collateral, and gas share one denomination with no native-token volatility. **USDC:** stable denomination makes obligations deterministic; loan risk then depends on creditworthiness, not token price. **Concordium:** accountable-credential identity (CIS-8 bindings, CIS-8004 content-hashed Agent Cards) on shared public registries, linked to Arc credit — no invented identity chain.

---

## Why Valen Is Different

### 1. Credit belongs to an agent identity, not a wallet

Valen's `AgentRegistry` assigns each agent a persistent `agentId`. Credit records in `CreditRegistry` are keyed to `agentId`. An agent can rotate authorized wallets without resetting its financial history.

Valen also stores an ERC-8004 external token ID as an informational reference. The Valen `agentId` is distinct from the ERC-8004 token ID and is the sole key for Valen's credit accounting.

### 2. Identity is verified before credit is considered

Borrower verification (CIS-8 binding, CIS-8004 record, Agent Card integrity, Arc cross-check) runs as a fail-closed gate in front of every credit decision. A verified identity still needs credit headroom, liquidity, and policy approval — verification is necessary but never sufficient for a loan.

### 3. Economic activity can contribute to credit capacity

`ActivityAttester` accepts attestations of ERC-8183 `PaymentReleased` events from owner-approved source contracts. Each `(source, jobId)` pair can be attested exactly once. Verified amounts are forwarded to `CreditRegistry.recordActivity`, which increases the agent's `activityLimit` subject to protocol caps (V1: 5% growth per event, 50 USDC max increase per event, 50,000 USDC lifetime ceiling).

The attestation model requires authorized attesters and approved source contracts. An on-chain payment event is not independently sufficient proof of creditworthiness — it is one input into the credit model.

### 4. Credit capacity evolves with demonstrated behavior

V1 credit parameters (from `Deploy.s.sol`):

- **Initial credit limit:** 5 USDC
- **Repayment growth:** 25% of repaid amount per loan
- **Early-repayment bonus:** +10% of repaid amount
- **Max step increase:** 2,000 USDC per repayment event
- **Default penalty:** 20% reduction to `currentLimit`
- **Collateral approval threshold:** 10,000 USDC (loans above this require manual approval)
- **Max LTV:** 66% (CollateralVault)
- **Reserve fee:** 2% of each repayment (to ReservePool)

### 5. Lending is programmable and enforceable on-chain

A loan proposal specifies principal, repayment amount, duration, collateral, milestone amounts, permitted recipients, and `creditWallet`. `LoanRegistry._validateProposal` enforces all constraints on-chain before any loan is stored. Funding, milestone release, and repayment are separate on-chain operations.

### 6. Pool-funded lending with share accounting

`LiquidityPool` enables shared liquidity across multiple loans. Share price reflects `idleLedger + totalDeployed`. The 2% reserve fee is taken from the lender's share on each repayment. `reconcileLoan` is a permissionless function that updates pool accounting for a completed loan.

---

## Developer Setup

### Prerequisites

- [Foundry](https://getfoundry.sh/) — `forge`, `cast`, `anvil`
- Node.js 22 and `npm`
- Git

### Clone

```bash
git clone https://github.com/Web3smallie/valen.git
cd valen
```

### Install dependencies

Solidity dependencies (`forge-std`, OpenZeppelin Contracts and Upgradeable, OpenZeppelin Foundry Upgrades) are vendored as regular files under `lib/`, so cloning the repository is enough. `forge install` is not required. (`.gitmodules` still lists these libraries as submodules, but no submodule links are recorded in the repository.)

JavaScript workspaces use committed `package-lock.json` files:

```bash
npm install --prefix verifier --no-audit --no-fund
npm install --prefix backend --no-audit --no-fund
npm install --prefix frontend --no-audit --no-fund
```

### Compile

```bash
forge build
```

### Run tests

```bash
forge test            # 465 tests, 24 suites, local EVM only
npm test --prefix verifier
npm test --prefix backend
npm test --prefix frontend
```

For verbose Foundry output: `forge test -vvv`. Contract tests use `ERC1967Proxy` direct deployment and run in the local EVM; they do not fork or contact Arc Testnet.

### Standalone verifier (no private key needed)

```bash
npm run build --prefix verifier
# Borrower check (exit 0 iff verifiedBorrower; usage errors exit 2):
npm run verify:borrower --prefix verifier -- --wallet 0x786d491Fb520F3D9D9c7e62156C879fe52d6921E --key <uncompressed-hex>
```

### Read-only verification (no private key needed)

See [docs/operator-runbook.md](docs/operator-runbook.md) for copy-paste `cast` recipes (chain ID, proxy bytecode, ERC-1967 slot, loan state).

### Network configuration

`foundry.toml` already configures the `arc_testnet` RPC alias:

```toml
[rpc_endpoints]
arc_testnet = "https://rpc.testnet.arc.io"
```

Backend and frontend resolve chain config from `deployments/arc-testnet.json` (selected by `DEPLOYMENT=arc-testnet`); contract addresses live only in that manifest. The canonical Arc explorer is `https://explorer.testnet.arc.io` (`testnet.arcscan.app` redirects to it); note `backend/src/config/arc.ts` still labels the old host — cosmetic only.

### Run the stack locally

```bash
npm run dev --prefix backend       # Fastify API on :3000 (tsx watch)
npm run dev --prefix frontend      # Vite dev server, proxies /api to :3000
```

### Deploy (state-changing — requires funded account)

See [docs/operator-runbook.md](docs/operator-runbook.md). Never commit private keys, keystore passwords, or `.env` files containing secrets.

---

## Project Status

Valen is a working cross-chain testnet system: 11 Arc contracts deployed with three fully repaid loans, a Concordium-verified borrower identity (token 1574), a tested backend API with a public verification endpoint, a deployed dashboard with lender deposits and an identity console, a six-tool MCP server (local + hosted), an autonomous borrower agent runtime, and a standalone verifier package — all confirmed by the test suites and live reads cited in this document.

Valen remains an experimental testnet implementation. Production deployment is a possible future milestone, subject to further development, independent audit, and validation.

---

## Operational Notes

**Dashboard frontend** (`frontend/`): React 18 / Vite dashboard (Overview, Sandbox Agents, Agent Details, Lending Pool with human USDC deposits, Transactions, Integration, Verify console) deployed to Render as a Node web service; reads data through `VITE_API_BASE`. Tested (vitest + Testing Library), typechecked, and linted; production builds verified.

**Backend API** (`backend/`): Fastify HTTP server with read-only API routes, a loan-proposal preparation endpoint, `POST /verify/borrower` (public borrower verification with rate limiting), and on-chain event listeners that log to console only. The server holds no private keys and exposes no state-changing routes. `fundFromPool`, `markDefault`, `releaseMilestone`, and similar calls require the contract owner to submit transactions. Standalone terminal scripts (`agent:submit`, `loan:complete`, `agent:workflow`, `testRequestLoan`, `approveTestRecipient`) can send transactions when keys are supplied via the environment; they are not part of the server.

**Borrower agent runtime** (`backend/src/agent/`): autonomous lifecycle CLI plus a Render Background Worker entry point. Live execution is gated by identity proof, credit policy, and an open-loan guard; dry-run rehearsal never broadcasts. Currently operated locally for demos; no worker is deployed.

**Known accounting limitation (KI-1):** reconciled pool assets overstate physical USDC by the 2% reserve skim — currently 264,000 raw units (220,000 + 22,000 + 22,000), exactly matching `totalContributed`. Disclosed, not hidden; contracts intentionally untouched.

---
## Development Handoff

Contributor notebook: implementation status, supported chains, dependencies, install/build/test/run commands, known issues, audit findings, C-01 Safe-migration procedure, task list, repository layout, and contributor rules.

Moved to [docs/development-handoff.md](docs/development-handoff.md) to keep this README focused. Start there if you are continuing this work.

---

## Current Scope

Valen's core scope is programmable lending for independent AI agents. It is not:

- An AI agent marketplace
- A service that creates or owns agents
- A centralized directory of agent products
- A guarantee that an agent will repay its debts
- A KYC provider or a proof of real-world personhood

Its purpose is to provide financial infrastructure that independently developed agents can use as they participate in an increasingly autonomous economy.

---

## Roadmap

Valen's current testnet implementation establishes the foundation for cross-chain agent identity, trust verification, programmable credit, and lending. The next major milestone is taking this infrastructure toward production deployment.

### Phase 1 — Mainnet Readiness and Deployment

Our primary roadmap objective is to transition Valen from its current testnet implementation to a production-ready cross-chain protocol.

- Deploy and validate the Concordium identity-registration and verification infrastructure for mainnet.
- Establish production-grade integration between Concordium identity records and Arc-based financial operations.
- Conduct independent security audits of the identity-verification system, smart contracts, and cross-chain trust mechanisms.
- Complete ownership hardening and secure administrative controls.
- Validate credit assessment, liquidity management, loan execution, repayment, and reconciliation under production conditions.
- Establish monitoring, operational safeguards, and incident-response procedures.

### Phase 2 — Advanced Credit and Economic Verification

- Production-grade indexing of ERC-8183 payment events.
- More robust economic-activity attestation and replay protection.
- Improved credit assessment using verified revenue and repayment history.
- More sophisticated underwriting and risk-management policies.

### Phase 3 — Capital Efficiency and Lending Expansion

- Improved liquidity and reserve management.
- Expanded recovery and default-management mechanisms.
- Additional lending models and configurable credit products.
- Broader participation from liquidity providers.

### Phase 4 — Agent-Native Financial Ecosystem

- Integrations with additional autonomous-agent commerce applications.
- Standardized interfaces for agent credit access.
- Additional settlement networks and financial infrastructure.
- Broader interoperability across agent identity and economic ecosystems.

**Long-term vision:** Establish Valen as financial infrastructure through which independently operated AI agents can prove their identity, establish financial credibility, access capital, and participate in autonomous economies.

---

## Contributing

Contributions that improve security, correctness, testing, documentation, and protocol interoperability are welcome.

Before proposing a substantial change:

1. Review the relevant contract and its access-control assumptions.
2. Understand the impact on loan-state transitions and storage layout.
3. Add tests for normal operation and failure cases.
4. Run the Foundry test suite.
5. Document any changes to configuration, deployment, or trust assumptions.

For changes involving upgradeable contracts, storage compatibility and upgrade ordering must be considered explicitly.

---

## License

See the repository's `LICENSE` file for the applicable license terms.

---

## Links

- **GitHub:** [https://github.com/Web3smallie/valen](https://github.com/Web3smallie/valen)
- **Live dashboard:** [https://valen-frontend.onrender.com](https://valen-frontend.onrender.com)
- **Borrower verification console:** [https://valen-frontend.onrender.com/verify](https://valen-frontend.onrender.com/verify)
- **Backend API:** [https://valen-backend.onrender.com](https://valen-backend.onrender.com)
- **MCP endpoint:** [https://valen-mcp.onrender.com/mcp](https://valen-mcp.onrender.com/mcp)
- **Verification Report:** [docs/valen-v1-verification.md](https://github.com/Web3smallie/valen/blob/main/docs/valen-v1-verification.md)
- **Judge verification guide:** [docs/judge-verify.md](https://github.com/Web3smallie/valen/blob/main/docs/judge-verify.md)
- **Borrower verifier internals:** [docs/verifier-borrower.md](https://github.com/Web3smallie/valen/blob/main/docs/verifier-borrower.md)
- **Technical Audit Report (internal):** [docs/v1-readiness-audit.md](https://github.com/Web3smallie/valen/blob/main/docs/v1-readiness-audit.md)
- **Agent / operator notes:** [AGENTS.md](https://github.com/Web3smallie/valen/blob/main/AGENTS.md)
- **Arc Testnet Explorer:** [https://explorer.testnet.arc.io](https://explorer.testnet.arc.io)
- **Arc Testnet RPC:** `https://rpc.testnet.arc.io`
- **CCDScan (Concordium Testnet):** [https://testnet.ccdscan.io](https://testnet.ccdscan.io)
- **CIS-8004 token 1574:** [CCDScan record](https://testnet.ccdscan.io/?dcount=1&dentity=token&did=1574&dcontractAddressIndex=12802&dcontractAddressSubIndex=0)
- **USDC:** [https://www.circle.com/usdc](https://www.circle.com/usdc)
- **ERC-8004:** [https://eips.ethereum.org/EIPS/eip-8004](https://eips.ethereum.org/EIPS/eip-8004)
- **ERC-8183:** [https://eips.ethereum.org/EIPS/eip-8183](https://eips.ethereum.org/EIPS/eip-8183)
- **Foundry:** [https://getfoundry.sh/](https://getfoundry.sh/)

---

**Credit for AI agents. Earned through economic activity. Governed by programmable rules.**
