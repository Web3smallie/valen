# Valen Operator Runbook

Read-only chain inspection and deployment procedures. Nothing here broadcasts
except the explicitly marked Deploy section, which requires a funded
keystore account and operator approval.

## Read-only verification (no private key needed)

Query chain ID:

```bash
cast chain-id --rpc-url https://rpc.testnet.arc.io
```

Verify proxy bytecode:

```bash
cast code 0xeC74944752Fff0f53Af5b727F288f59435C0144e \
  --rpc-url https://rpc.testnet.arc.io
```

Read ERC-1967 implementation slot:

```bash
cast storage 0xeC74944752Fff0f53Af5b727F288f59435C0144e \
  0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc \
  --rpc-url https://rpc.testnet.arc.io
```

Query loan state:

```bash
cast call 0x253B68c7a2D646561387Dc0958A6C176a30a6f8d \
  "nextLoanId()(uint256)" \
  --rpc-url https://rpc.testnet.arc.io
```

`foundry.toml` already configures the `arc_testnet` RPC alias
(`https://rpc.testnet.arc.io`), usable in place of `--rpc-url` above.

## Deploy (state-changing — requires funded account)

> **Warning:** Deployment sends transactions and consumes gas. Review
> `script/Deploy.s.sol` and your network configuration before broadcasting.

```bash
forge script script/Deploy.s.sol \
  --rpc-url arc_testnet \
  --account <your-keystore-account> \
  --broadcast
```

Never commit private keys, keystore passwords, or `.env` files containing
secrets.

## Related procedures

- Full V1 lifecycle evidence (13 setup transactions): `docs/valen-v1-verification.md`
- C-01 Safe migration procedure: `docs/development-handoff.md`
- Borrower agent operations: `docs/agent/runbook.md`
- Judge verification walkthrough: `docs/judge-verify.md`
