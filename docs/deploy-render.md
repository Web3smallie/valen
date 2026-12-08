# Deploy Valen to Render (free tier)

Three public services from one Blueprint ([render.yaml](../render.yaml) at the
repo root), all independent Node.js Web Services on `plan: free`: the
authenticated MCP API, the public REST API, and the dashboard (a tiny
zero-dependency Node server delivering the Vite build with SPA fallback).
Nothing here deploys contracts, creates wallets, signs transactions, or
stores private keys — the borrower agent stays operator-run (see "What is
not deployed" below).

## Service architecture

| Service | Type | Root | Serves |
|---|---|---|---|
| `valen-mcp` | Web Service (Node) | `backend` | Authenticated Streamable HTTP MCP on `/mcp`, open `/health` |
| `valen-backend` | Web Service (Node) | `backend` | Public read-only REST API + loan preparation, open `/health` |
| `valen-frontend` | Web Service (Node) | `frontend` | Dashboard (`server.mjs` serves `dist/`), open `/health`, SPA fallback to `/index.html` |

The dashboard calls the backend directly in the browser, so the backend
allow-lists the dashboard origin via exact-origin CORS (`VALEN_CORS_ORIGINS`).
The MCP service is unchanged by this document — its bearer auth, Host/Origin
gates, and configuration are covered where it was built, not here.

## Required environment variables

Set in the Render Dashboard (or accept the Blueprint defaults). Render
injects `PORT` (and `RENDER_EXTERNAL_HOSTNAME`) itself; never set those.

`valen-mcp` (unchanged, shown for completeness):

| Variable | Value | Required |
|---|---|---|
| `NODE_VERSION` | `22` | Yes |
| `ARC_TESTNET_RPC_URL` | `https://rpc.testnet.arc.io` | Yes |
| `VALEN_MCP_AUTH_TOKEN` | Render-generated (`generateValue`) | Yes |

`valen-backend`:

| Variable | Value | Required |
|---|---|---|
| `NODE_VERSION` | `22` | Yes |
| `ARC_TESTNET_RPC_URL` | `https://rpc.testnet.arc.io` | Yes |
| `DEPLOYMENT` | `arc-testnet` | Yes |
| `VALEN_CORS_ORIGINS` | `https://valen-frontend.onrender.com` | Yes for dashboard use |
| `VALEN_DISABLE_LISTENERS` | `1` | Recommended on hosted API |

`VALEN_CORS_ORIGINS` is a comma-separated allowlist of full origins
(scheme included, no trailing slash, no wildcard — `*` entries are
ignored). It must match the deployed frontend origin exactly, or browsers
block dashboard API calls. `VALEN_DISABLE_LISTENERS=1` skips the console
event watchers, which are pure baseline RPC load on a hosted API; local
development keeps them on unless the variable is set to `1` or `true`.

`valen-frontend` (baked into the build at deploy time — changing the
backend URL requires a rebuild):

| Variable | Value | Required |
|---|---|---|
| `NODE_VERSION` | `22` | Yes |
| `VITE_API_BASE` | `https://valen-backend.onrender.com` | Yes |

Optional backend tuning (defaults are production-sane, unset in Blueprint):
`LOG_LEVEL` (default `info`), `HOST` (default `0.0.0.0`),
`VALEN_VALIDATE_PACING_MS` (default `400`; spacing between boot validation
reads against the rate-limited public RPC).

## Build and start commands

Backend services share one build sequence (the backend `prebuild`
integrity gate needs the verifier's pinned toolchain first, mirroring CI):

- Build (MCP and backend): `npm install --prefix ../verifier --no-audit
  --no-fund && npm run build --prefix ../verifier && npm ci --no-audit
  --no-fund && npm run build`
- MCP start: `npm run mcp:http`
- Backend start: `npm start` (keeps the historical
  `--experimental-vm-modules` flag; investigated and found unnecessary,
  but deliberately left in place — see below)
- Frontend build: `npm ci --no-audit --no-fund && npm run build`;
  frontend start: `npm start` (`node server.mjs`, serves `dist/`)

On the `--experimental-vm-modules` flag: the backend was booted with and
without it against live testnet RPC and behaved identically (validation,
health, and live pool reads all green), and the codebase has no dynamic
imports, `vm` usage, or worker threads that could need it — it dates
unexplained from the first backend commit and is almost certainly
vestigial. It is harmless to keep and was left untouched; removing it is
a safe follow-up to confirm from first-deploy boot logs.

## Deployment order

1. Push `master` with this Blueprint, then create a Render Blueprint
   instance from the repo. Render provisions all three services; each
   builds independently and there is no required creation order.
2. Confirm the actual `*.onrender.com` hostnames after the first deploy.
   If Render renames a service (collision) or a custom domain is added,
   update `VITE_API_BASE` on the frontend (rebuilds) and
   `VALEN_CORS_ORIGINS` on the backend (redeploys) to match.
3. Copy the generated `VALEN_MCP_AUTH_TOKEN` from the MCP service into
   the MCP client's `Authorization: Bearer` header.

## Smoke tests

Replace hostnames if yours differ. All `/health` probes must answer 200.

```bash
# MCP + backend + frontend liveness
curl -s https://valen-mcp.onrender.com/health
curl -s https://valen-backend.onrender.com/health
curl -s https://valen-frontend.onrender.com/health

# MCP rejects unauthenticated protocol calls
curl -s -o /dev/null -w "%{http_code}\n" -X POST https://valen-mcp.onrender.com/mcp \
  -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
# expect: 401

# Backend serves live chain reads
curl -s https://valen-backend.onrender.com/pool | head -c 200

# CORS preflight from the dashboard origin
curl -s -D - -o /dev/null -X OPTIONS https://valen-backend.onrender.com/pool \
  -H 'origin: https://valen-frontend.onrender.com' | grep -iE '^HTTP|access-control'
# expect: 204 with access-control-allow-origin, -methods, -headers

# Frontend serves the app and SPA routes fall back to index.html
curl -s -o /dev/null -w "%{http_code}\n" https://valen-frontend.onrender.com/
curl -s -o /dev/null -w "%{http_code}\n" https://valen-frontend.onrender.com/agents/1
# expect: 200, 200
```

## Free-tier cold-start limitations

- Free web services sleep after idle. First request after sleep waits for
  a full boot: dependency install is cached, but backend startup runs
  ~46 paced validation reads (~20–25 seconds on a healthy RPC) plus the
  framework listen, so expect roughly half a minute before `/health`
  turns green. The MCP service boots faster (pinned finality reads plus
  its own retry loop) and its stateless design is safe across sleep/wake
  cycles — no session survives, none is needed. The dashboard boots in
  ~1–2 seconds of Node startup (Render's own wake provisioning dominates
  the ~1-minute total), but it sleeps like any free web service.
- An external uptime monitor may poll the frontend `/health` endpoint
  (deliberately lightweight: no disk I/O, tiny JSON body). This does
  not guarantee uninterrupted availability and does not override
  Render's free-tier restrictions: awake time still consumes the shared
  monthly instance-hour budget, and Render may still suspend services
  that exhaust it. There is intentionally no internal keep-alive loop
  or self-pinging mechanism in the codebase.
- If the public RPC is degraded at boot, backend validation now retries
  the whole run twice more at 10-second spacing before failing closed;
  a down RPC therefore extends a failed deploy by under a minute of
  retry delay rather than hanging. Watch the first deploy's logs to
  confirm each service's real boot time.
- No in-memory state is relied upon anywhere: listeners are disabled on
  the hosted backend, caches are TTL-bound, and every response derives
  from live chain reads — so cold starts are slow but always correct.

## What is not deployed

The autonomous borrower agent (`backend/src/agent`, `agent:*` npm
scripts) is deliberately absent from this Blueprint: it holds signing
keys, runs finite approved executions rather than serving traffic, and
Render has no free worker/cron tier to host it. It stays operator-run
from an approved machine with keys in ambient environment (never in the
repo): dry-run with `npm run agent:workflow --prefix backend`, and only
broadcast with `--live` after explicit per-run approval.
