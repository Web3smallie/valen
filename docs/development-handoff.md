# Valen Development Handoff

> Contributor notebook moved out of the README on 2026-12-09 to keep the
> project front page focused. Snapshot below is current as of 2026-12-09
> unless a subsection says otherwise.

This section is a snapshot taken on **2026-12-09** so a new developer or agent can continue without prior context. It supersedes the 2026-11-18 snapshot (preserved in git history), whose claims about missing Concordium, frontend, and backend work are now outdated. Everything here is either verified (and says how) or explicitly marked unverified.

### Implementation status

| Area | Status | Evidence / notes |
|---|---|---|
| 11 UUPS contracts (`src/`) | Implemented; deployed on Arc Testnet | Addresses in [Deployment (README)](../README.md#deployment); on-chain wiring in `docs/valen-v1-verification.md` |
| Foundry tests (`test/`) | 465 passing, 0 failing, 24 suites | `forge test`, run 2026-12-09 |
| Full lifecycles on testnet | Three loans (0, 1, 2) funded, repaid, reconciled | Receipts in [On-Chain Evidence (README)](../README.md#on-chain-evidence); census verified live 2026-12-09 |
| Backend (`backend/`) | Implemented, tested, deployed to Render | Fastify API + `/verify/borrower`, 569 vitest tests passing (2026-12-09 full run), typecheck/lint/build green |
| Frontend (`frontend/`) | Implemented, tested, deployed to Render | React/Vite dashboard, 7 screens across 8 routes incl. lender deposits + `/verify`, 23 tests |
| MCP server (`backend/src/mcp/`) | Six tools, stdio + hosted authenticated HTTPS | `docs/mcp.md`; `https://valen-mcp.onrender.com/mcp` |
| Borrower agent (`backend/src/agent/`) | Lifecycle + worker CLIs, tested | Dry-run verified live; live runs need explicit operator approval per run |
| Verifier (`verifier/`) | Standalone B1–B9 package + CLI | `docs/verifier-borrower.md`; `npm run verify:borrower --prefix verifier` |
| Concordium identity | Borrower binding + token 1574 verified live | CCDScan links in [On-Chain Evidence (README)](../README.md#on-chain-evidence) |
| C-01 ownership migration | **Tooling prepared; migration NOT executed** | See [C-01 status](#c-01-remediation-status); owner still the deployer EOA (re-checked 2026-12-09) |
| Independent security audit | None recorded in this repository | `docs/` contains internal read-only reviews only |
| Mainnet | Not deployed, not prepared | Testnet only |

### Supported chains and deployment

- **Arc Testnet** (chain ID `5042002`, RPC `https://rpc.testnet.arc.io`). USDC `0x3600000000000000000000000000000000000000` (6 decimals as ERC-20; native gas view uses 18 decimals).
- **Concordium Testnet** (gRPC `grpc.testnet.concordium.com:20000`): shared CIS-8 `<12801,0>` and CIS-8004 `<12802,0>` registries; Valen holds records (token 1574), not contracts.
- The 11 proxy addresses are in [Deployment (README)](../README.md#deployment).
- **Current owner of all 11 proxies:** the deployer EOA `0xB0E8Ba6aFe21371AD4001e611224FC200FD10144`, re-checked read-only 2026-12-09. No Safe exists and no ownership has been transferred.
- Test collateral token: EURC `0x89B50855Aa3bE2F677cD6303Cec089B5F319D72a`, configured in `CollateralVault` at 1.08 USD.

### Integrations and dependencies

| Dependency | Use | Status |
|---|---|---|
| Foundry (`forge`, `cast`) | Build, test, scripts | Used; `foundry.toml` sets `ffi = true` (required by OpenZeppelin Foundry Upgrades; keep in mind when running untrusted scripts) |
| OpenZeppelin Contracts Upgradeable v5.7.0, OZ Foundry Upgrades, forge-std | Contracts and tests | Vendored in `lib/` |
| ERC-8004 | Informational external identity reference stored per agent | Reference only; not used in credit logic |
| ERC-8183 | `PaymentReleased` events attested via `ActivityAttester` | Attestation contract implemented; no production indexer exists |
| Concordium CIS-8 / CIS-8004 | Key bindings + Agent Cards on shared testnet registries | Live; verified via gRPC + CCDScan |
| `@concordium/web-sdk`, gRPC transport | Concordium reads from verifier/agent/backend | Declared in `backend/package.json` / `verifier/package.json` |
| Safe v1.4.1 | Planned owner for C-01 | Not deployed |
| Backend: Fastify 5, viem 2, dotenv | API server, MCP server, agent CLIs | Declared in `backend/package.json`; lockfile committed |
| Frontend: React 18, Vite 6, wagmi 2, ConnectKit, Tailwind 3, viem 2 | Dashboard | Declared in `frontend/package.json` (npm + lockfile); no Circle SDKs present |
| Render | Free-tier hosting for MCP, backend, frontend | `render.yaml` (3 web services; no worker deployed) |

### Install, build, test, run

**Contracts**

```bash
forge build
forge test            # 465 tests, local EVM only
```

**Backend** (Node.js 22; `npm` lockfile is committed)

```bash
cd backend
cp .env.example .env     # RPC URL, DEPLOYMENT, server port; never commit .env
npm install
npm run dev              # tsx watch, default port 3000
npm run typecheck
npm test                 # vitest
```

Contract addresses resolve from `deployments/<DEPLOYMENT>.json`, not from environment overrides. `DEPLOYER_PRIVATE_KEY` / `BORROWER_PRIVATE_KEY` are only for standalone terminal scripts and the local agent CLIs, must never be set for the server, and must never leave the operator's machine.

**Frontend** (Node.js 22; `npm` lockfile is committed)

```bash
cd frontend
npm install
npm run dev              # Vite; proxies /api to http://localhost:3000
npm test                 # vitest + Testing Library
```

**Verifier**

```bash
npm install --prefix verifier && npm run build --prefix verifier
npm test --prefix verifier
```

### Known issues and limitations

- **KI-1 reserve skim (verified live):** reconciled pool assets exceed physical USDC by 242,000 raw units (0.242 USDC). Disclosed in census output; contracts intentionally untouched.
- **CI may fail on formatting:** `.github/workflows/test.yml` runs `forge fmt --check`, which reports diffs; the workflow also uses `submodules: recursive` although `lib/` is vendored with no submodule links. Re-check in CI before trusting a green badge.
- `.gitmodules` is stale (see above).
- `backend/src/config/arc.ts` labels `https://testnet.arcscan.app`, while documentation uses `https://explorer.testnet.arc.io`. The former redirects to the latter (verified 2026-12-09), so the doc URL is canonical; the code label is cosmetic only.
- A test cannot prove "no transfer before the abort" for ownership migration, because a revert rolls state back. That ordering rests on code review of `resume()`.
- `transferOwnership` is single-step in the installed OpenZeppelin v5.7.0 contracts. A wrong Safe address would lock the protocol permanently.

### Outstanding audit findings

`docs/v1-readiness-audit.md` (internal, read-only review) lists findings by severity. C-01 (single EOA controls all admin and upgrade authority) remains open: remediation prepared, not executed. H-01 through H-03 (pool reconciliation race, reconcile-all gas/DoS at the active-loan cap, reserve-skim migration state) and the recorded Medium items remain as documented. Read the report before changing any contract. The full audit recommends independent third-party review before mainnet.

### C-01 remediation status

**Goal:** move ownership of all 11 proxies from the deployer EOA to a 2-of-3 Safe.

**Prepared and committed**

- `script/TransferOwnership.s.sol`: `preflightChecks()`, `run()`, `resume()`, `verifyTransfer()`. It checks all 11 proxy owners before any transfer, skips proxies already at the Safe, queues deployer-owned proxies, and aborts on any unexpected owner. Safe checks: code present, slot 0 and `masterCopy()` equal the expected L2 v1.4.1 singleton, threshold exactly 2, owner list exactly the three approved signers.
- `test/TransferOwnership.t.sol`: local EVM tests.
- `AGENTS.md`: operational notes for the migration.

**Not done**

- No Safe has been created; no signer addresses have been collected or verified.
- `SAFE_ADDRESS`, `SIGNER_1`, `SIGNER_2` and `SIGNER_3` are intentionally `address(0)`. Do not fill them in until the Safe and all three signers are independently verified. While unset, the script cannot proceed past its first check.
- No `transferOwnership` transaction has been sent. No dry run against a real Safe has been performed.

**Limitations (be precise about these)**

- The slot-0 and `masterCopy()` checks are consistency checks, not proof the address is genuine Safe code. A purpose-built contract could pass them. Manual verification (deployment transaction came from the canonical factory; source inspected on the explorer) is required and is listed in the script header.
- The real script's Safe checks, proxy checks, `run()`, `resume()` and post-transfer verification have never been executed by a test. They first run against real state during a live `preflightChecks()` dry run.
- Inside `run()`/`resume()`, the post-broadcast owner reads occur in the script's local simulation. Confirm real results with transaction receipts and a standalone `verifyTransfer()`.

**Operational consequences after migration:** every `onlyOwner` call and every upgrade becomes a Safe transaction. `LoanVault.releaseMilestone` for pool-funded, non-direct-disbursement loans requires the Safe as caller.

### Task list

| Done | Outstanding |
|---|---|
| 11 contracts implemented and deployed to Arc Testnet | Create and verify the 2-of-3 Safe; collect verified signer addresses |
| Three loan lifecycles demonstrated on testnet (loans 0, 1, 2) | Execute the ownership migration (needs explicit owner approval) |
| Concordium borrower identity registered and verified (token 1574) | Address remaining audit findings |
| Backend API, MCP server (stdio + hosted), frontend dashboard shipped | Independent audit before mainnet |
| Borrower agent runtime + lifecycle CLIs with dry-run rehearsal | Production indexer for ERC-8183 activity |
| On-chain verification, audit reports, judge verification console | — |

### Repository layout

```text
src/            11 UUPS contracts and interfaces
script/         Deploy, UpgradeV4, UpgradeRevenueRouter, TransferOwnership
test/           Foundry tests
backend/        Fastify API, MCP server, ABIs, agent CLIs, event listeners, vitest tests
frontend/       React/Vite dashboard (7 screens, 8 routes incl. /verify)
verifier/       Standalone Concordium/Arc verification package + CLI
docs/           Verification/audit reports, runbooks, judge guides, pitch material
deployments/    Chain deployment manifests (contract addresses)
lib/            Vendored Solidity dependencies
agent-card/     Commit-pinned Agent Card JSON files
AGENTS.md       Notes for agents and operators (addresses, C-01 procedure)
```

### Rules for anyone continuing this work

- Never commit `.env` files, private keys, seed phrases, API keys or credentialed RPC URLs. `.gitignore` excludes the common cases; check before every commit.
- Do not broadcast transactions, deploy, upgrade, or transfer ownership without the project owner's explicit approval.
- Do not describe unfinished features as complete or invent deployment details.
- Re-run `forge test` after any change to `src/`, `script/` or `test`.
