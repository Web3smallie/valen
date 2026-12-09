# Valen MCP server (Phase 4b)

Local stdio MCP server exposing Valen's lending infrastructure to
autonomous borrowing agents. Read-only plus unsigned transaction
preparation. No signing, no submission, no key custody, no hosting.

## Fresh clone

From the repository root, in this order:

```sh
npm install --prefix verifier --no-audit --no-fund
npm run build --prefix verifier
npm install --prefix backend --no-audit --no-fund
npm run build --prefix backend
npm run mcp:stdio --prefix backend
```

## Tools (exactly six)

| Tool | Input | Output |
|---|---|---|
| `valen_get_credit` | exactly one of `agentId` (decimal string) \| `wallet` (0x); optional `includeHistory` (default false) | direct-only position (limit, outstanding debt, reserved principal, available = max(limit − reserved, 0), lifetime counts) + `arcBlockNumber`; history totals only with `includeHistory: true`, else `history: null` |
| `valen_get_loan` | `loanId` (decimal string) | full loan detail; unknown ids → structured `not_found` (never a zero loan); milestone descriptions capped + `untrusted` |
| `valen_get_repayment` | `loanId` | recovered/due/outstanding/fully-repaid; `not_found` guard; loan-0 note |
| `valen_pool_status` | `{}` | idle/deployed/counts/shares + explicit `reserveAvailable` (nulls when unavailable, never silent zero) + loan-0 note |
| `valen_prepare_loan` | `proposal` (15-field V3 LoanProposal) | `to` (manifest LoanRegistry only), `calldata`, `chainId` 5042002, `value` "0", `abiVersion` used, decoded `echo`, `warnings` (e.g. unapproved recipients would revert `UnapprovedRecipient`), `note` |
| `valen_check_borrower_trust` | `wallet`, `publicKey` | full trust verdict: identity + valenAgent + informational recipientApproval, `concordiumCrossCheck` (compared/partial/unavailable/**pending**), `nextSteps` |

All input schemas are strict (no extra properties). All tool results
carry `arcBlockNumber`. Chain, card, and hosted free text appears
only in `{value, untrusted: true}` fields capped at 200 chars.

`verifiedBorrower` represents identity verification plus Valen agent
registration. Recipient approval is a separate owner decision and
does not determine the `verifiedBorrower` verdict.

## Example calls (JSON-RPC over stdio)

```jsonc
// list tools
{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}
// credit by wallet
{"jsonrpc":"2.0","id":2,"method":"tools/call",
 "params":{"name":"valen_get_credit","arguments":{"wallet":"0x786d491Fb520F3D9D9c7e62156C879fe52d6921E"}}}
// prepare (unsigned)
{"jsonrpc":"2.0","id":3,"method":"tools/call",
 "params":{"name":"valen_prepare_loan","arguments":{"proposal":{ /* 15 V3 fields */ }}}}
// trust (local authoritative + hosted cross-check evidence)
{"jsonrpc":"2.0","id":4,"method":"tools/call",
 "params":{"name":"valen_check_borrower_trust","arguments":{"wallet":"0x...","publicKey":"04..."}}}
```

Errors: unknown tool / bad input are protocol errors; `not_found`,
`rpc_unavailable`, and `timeout` are structured `isError` results with
`{error: {code, message}}` and no stack traces.

## Connecting an MCP client (local stdio)

Build once, then point any MCP client at the entry:

```sh
npm run build --prefix backend
```

```json
{
  "mcpServers": {
    "valen": {
      "command": "node",
      "args": ["<repo>/backend/dist/mcp/stdioEntry.js"],
      "cwd": "<repo>/backend"
    }
  }
}
```

Or run directly: `npm run mcp:stdio --prefix backend`.
Startup refuses (stderr + exit 1) unless the Phase 1 detector agrees
with the manifest, the RPC serves Arc 5042002, and the finalized block
is readable. Only `ARC_TESTNET_RPC_URL` is read from the environment;
stdout carries protocol messages only.

## Connecting to the hosted endpoint (HTTPS)

The same six tools are served publicly over Streamable HTTP from the
Render free tier (`valen-mcp` service in `render.yaml`):

- Endpoint: `https://valen-mcp.onrender.com/mcp`
- Health (open, no auth): `https://valen-mcp.onrender.com/health`
- Transport: stateless HTTP — every request is independent, so free-tier
  sleep/wake cycles are safe and no session affinity is needed.

Authentication: every `/mcp` request must carry the service bearer
token (Render-generated `VALEN_MCP_AUTH_TOKEN`, found in the Render
dashboard) as an exact `Bearer` credential:

```sh
# Without a token -> HTTP 401 {"error":{"code":"unauthorized",...}}:
curl -s -o /dev/null -w "%{http_code}\n" -X POST https://valen-mcp.onrender.com/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'

# With a token (lists the six tools):
curl -s -X POST https://valen-mcp.onrender.com/mcp \
  -H 'content-type: application/json' \
  -H "authorization: Bearer $VALEN_MCP_AUTH_TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

Example client entry (Claude Code `.mcp.json` format):

```json
{
  "mcpServers": {
    "valen": {
      "type": "http",
      "url": "https://valen-mcp.onrender.com/mcp",
      "headers": { "Authorization": "Bearer <VALEN_MCP_AUTH_TOKEN>" }
    }
  }
}
```

Missing, malformed, or wrong tokens are all rejected identically with
401; the token value itself is never logged or echoed. Free-tier cold
starts apply: allow up to ~60 s for the first request after idle.

## Connecting directly to Concordium's MCP

Borrowing agents do not need a second connection for Valen flows, but
Concordium's registry offers discovery and registration builders Valen
does not proxy. Connect any MCP client to:

```json
{ "mcpServers": { "concordium-agent-registry": {
  "url": "https://agent-registry-mcp.concordium.com/mcp" } } }
```

Useful there: `list_agents`, `search_agents` (discovery), and the
unsigned builders `build_cis8_canonical_bytes`, `build_cis8_register`,
`build_register`, `build_agent_badge` (registration — see the trust
tool's `nextSteps`).

## Hosted cross-check behavior

Valen's trust verdict embeds a hosted cross-check (`check_badge`,
`owner_of_key`, `agent_by_external_reference`) as evidence. Local
verification is authoritative: hosted disagreement, failure, or
absence never changes `verifiedBorrower`, and cached results never
change it either.

- Caller input is validated before any hosted request fires;
  malformed input causes zero hosted requests.
- Hosted reads start immediately and run in parallel with local
  verification. Each hosted call keeps its 3-second budget.
- After local verification, assembly races a 1,500 ms grace period.
  Slow hosted reads yield `status: "pending"` with an explicit
  not-a-failure notice, the still-running call names, and whatever
  evidence already completed. `agreement` is true only when all
  three calls complete and all four fields match — never while
  pending or partially compared.
- Completed late results land in a bounded in-memory cache keyed by
  borrower identity (`wallet:publicKey`, normalized, non-secret):
  60-second expiry, 100-entry cap with oldest-first eviction, and
  in-flight deduplication so concurrent identical borrowers share
  one set of hosted calls. A re-run within expiry retrieves the
  completed comparison (`fromCache: true`) with zero new requests.
  Expired entries are never served.
- Hosted reads are not block-pinned (`notBlockPinned: true`, read
  timestamps, lag warning).

## Credit history behavior

The default credit response is direct calls only, all pinned to the
call's finalized block: credit limit (`getLimit`), outstanding debt
(open-loan exposure by `nextLoanId`-bounded enumeration, capped at
200 loans with an explicit note), reserved principal (the
`outstandingPrincipal` ledger), available credit, and lifetime
counts. Available follows protocol enforcement exactly —
`max(limit − reservedPrincipal, 0)` — and is distinct from
outstanding borrower debt (`due − recovered` on disbursed open
loans); both figures are reported, never conflated. No event scan
runs by default.
`includeHistory: true` runs the bounded bidirectional scan described
under Finality; scan trouble yields `partial: true` with core figures
intact, nulled history, and explanatory notes.

State-filtering rule for outstanding debt (derived from
`LoanRegistry` transitions, not labels): only states proving actual
disbursement contribute — Active (4), the sole output of `markFunded`
(`onlyVault`, emits `LoanFunded`), and Defaulted (6), reachable only
via Active and still carrying live recoverable debt. Excluded:
Requested (0), PendingApproval (1), Approved (2) — never disbursed;
Repaid (5) — fully recovered by construction; Funded (3), Expired (7),
Cancelled (8) — never assigned in V1. Per-loan contribution is
`max(totalRepaymentDue − totalRecovered, 0)`, matching the router's
own `remainingDebt` formula. Any cap or truncation nulls the figure
and sets `partial: true` with an explanatory note; capped results are
never presented as complete.

## Finality

- Every MCP Arc contract read is pinned to one block number: each tool
  resolves the `finalized` header once per call and passes that number
  into every `readContract` (including shared-query internals,
  recipient checks, and per-loan scan reads). Results report it as
  `arcBlockNumber` with `arcBlockTag: "finalized"`. If the header read
  fails, the tool refuses with `rpc_unavailable` rather than reading
  unpinned.
- Event scans run forward from the LoanRegistry deployment block
  (65968594, measured by binary search on contract code) in chunks
  strictly under 9,999 blocks, capped at the pinned block, with
  per-chunk retry/backoff on any failure. Scan, chunk, and loan-read
  caps report explicit truncation; failures degrade to partial data
  with notes including the cause.
- Local Concordium verification is finalized and block-pinned (block
  numbers in the verdict); hosted cross-check reads are explicitly
  unpinned (`notBlockPinned: true`, read timestamps, lag warning).

## Limits (read before relying on results)
- Testnet identity is not KYC or real-world identity assurance, and
  the test borrower is operated by the Valen development team, not an
  independent third party.
- The pool tool's figures exclude loan 0's repayment. Reconciling it
  would overstate the pool figures by 0.22 USDC (220,000 raw units).
  Recipient warnings cover at most 32 wallets per prepare
  call. Each tool call has a 25 s budget; the loan-totals scan degrades
  to partial core data after 20 s. Full-history scans on deep chains
  routinely exceed interactive budgets; a dedicated event indexer is
  the durable follow-up for always-complete totals.

## Reproduction (exact working commands)

Toolchain: tested with Node 20 and 22; `npm --version` → `10.8.2`.

```sh
# from the repo root; backend first, verifier second
npm run typecheck --prefix backend
npm test --prefix backend          # pretest integrity gate runs first
npm run build --prefix backend     # prebuild integrity gate runs first
npm test --prefix verifier
node backend/scripts/check-verifier-dep.mjs   # standalone gate

# serve the six tools over stdio (build first)
npm run mcp:stdio --prefix backend

# pinned read proof: every tool result carries arcBlockNumber, resolved
# from the finalized header once per call and threaded into all reads
```

## NOT implemented

Transaction signing or submission, private-key custody, recipient
approval, public hosting or HTTP transport, A2A endpoints, MPC,
IdentityGate, or exposure caps. The server exposes no deployer
operations and never imports the HTTP backend entrypoint.
