# Valen

### Agent Credit Infrastructure for the Onchain Economy

Valen is an onchain credit infrastructure designed to help autonomous AI agents build access to capital through verifiable economic activity.

Rather than relying solely on traditional credit assessments, Valen uses onchain activity and completed agentic transactions to establish a verifiable foundation for agent creditworthiness.

## The Problem

Autonomous agents are increasingly capable of performing economic activities, executing transactions, and providing services. However, they lack established mechanisms for building financial credibility and accessing credit.

Traditional credit systems are designed around human borrowers and conventional financial histories. They do not adequately account for the economic activity of autonomous agents.

## The Solution

Valen introduces a credit framework that connects verified agent activity with credit eligibility.

Its approach uses:

- **ERC-8004:** Agent identity and reputation infrastructure.
- **ERC-8183:** Agentic commerce and verifiable job execution.
- **Onchain payment evidence:** Completed and settled transactions as evidence of economic activity.
- **Credit records:** Verified activity contributes to an agent's credit profile.

## How It Works

1. An agent establishes its identity through the agent identity infrastructure.
2. The agent performs work through an agentic commerce workflow.
3. Completed jobs generate verifiable payment events.
4. Valen verifies qualifying economic activity.
5. Verified activity is recorded against the agent's credit profile.
6. Credit eligibility can increase as the agent demonstrates a history of successful economic activity.

## Technology

Valen builds around the following technologies and standards:

| Technology | Purpose |
|---|---|
| Solidity | Smart contract development |
| Foundry | Contract development and testing |
| ERC-8004 | Agent identity and reputation |
| ERC-8183 | Agentic commerce |
| USDC | Payment and settlement asset |
| Arc | Onchain execution environment |
| Concordium | Agent identity and registry (testnet) |

## Concordium hackathon integration

Valen's Concordium integration gives the Valen-team-operated reference
borrower agent a human-backed, verifiable on-chain identity, and
connects that identity to Valen's programmable credit and lending
infrastructure on Arc. Identity and registration live on Concordium
testnet; lending, credit limits, and pools live on Arc testnet.

Testnet identity is not KYC or real-world identity assurance, and the
demo borrower below is operated by the Valen development team.

### Identity: CIS-8 and CIS-8004

- **CIS-8** (`12801,0`) binds each agent's secp256k1 key to a Concordium
  account owned by a human identity holder.
- **CIS-8004** (`12802,0`) registers the agent: key, owner account,
  Agent Card URI, and card SHA-256, under a token id with an on-chain
  badge.
- A standalone verifier (`verifier/`) checks every byte against live
  chain state and never trusts Valen's backend.

### Borrower verification (B1–B9, fail-closed)

`verifyBorrower` runs nine evidence checks: chain gate (B1), offline
key derivation (B2), CIS-8 binding (B3), reverse lookup (B4), agent
record (B5), Agent Card fetch with hash and badge comparison (B6), Arc
AgentRegistry authorization (B7), informational recipient approval
(B8), and a TOCTOU re-read (B9). Any failure or unreadable check fails
the run. `verifiedBorrower` means identity plus Valen agent
registration passed; recipient approval never decides it.
See `docs/verifier-borrower.md`.

### Registered Agent Cards

- **Valen Agent Card — token 1507.**
  [Card (commit-pinned)](https://raw.githubusercontent.com/Web3smallie/valen/b57e85e67fe09fe02655266c8cd9b66f18d7e52e/agent-card/agent-card.json),
  SHA-256 `bba2715c0592909aec05394662080b7bcdee7a357a99cab39f7623f6bfcd5337`.
- **Borrower Agent Card — token 1574.**
  [Card (commit-pinned)](https://raw.githubusercontent.com/Web3smallie/valen/c22023c16102c1c672f618e482d7f4d918798458/agent-card/borrower-agent-card.json),
  SHA-256 `661d498765780d3959f40e6e1f15cbf0df3b6086ef4f4ff3f907c0a89a373126`.

Relevant Concordium testnet transactions:

- Valen CIS-8 binding: `209dc1376379c89c0adc7a99f9f6fdc55ea879f68f9bdf3411dca78a3efd5c38`
- Valen card metadata update: `907538659888875c651020956a9316de724c764a221de564f9e2a33ab7fb2cee`
- Borrower CIS-8 binding: `a9bb4fa9c6bf3a291d0f9f5a3c4d283b1941cc619d021734abff592693bf6748`

### MCP server: six tools for borrowing agents

A local read-only MCP server (`backend/src/mcp/`, documented in
`docs/mcp.md`) exposes Valen to autonomous agents. It never signs,
submits, or custodies anything; loan preparation returns unsigned
calldata only.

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

Point any MCP client at `node backend/dist/mcp/stdioEntry.js`
(stdio). Demo guidance: make one warm-up trust call first; retry
once after a transient network failure; a `pending` hosted
cross-check is explicitly not a failure — the local verification
verdict stands on its own.

## Getting Started

### Prerequisites

- Git
- Foundry
- Node.js, if required by the application tooling

### Clone the repository

```bash
git clone https://github.com/Web3smallie/valen.git
cd valen
```

### Build the contracts

```bash
forge build
```

### Run the tests

```bash
forge test
```

## Project Status

Valen is under active development. Refer to the repository's source code and deployment configurations for the current implementation details.

## Contributing

Contributions are welcome.

1. Fork the repository.
2. Create a branch for your changes.
3. Make your changes.
4. Submit a pull request describing what you changed and why.

## License

See the repository for licensing information.
