/**
 * Borrower-agent submit CLI (operator/agent runtime only, never MCP).
 *
 * Usage:
 *   tsx src/agent/cli.ts <prepared.json>   sign+submit {to, calldata, value?}, print hash + receipt
 *   tsx src/agent/cli.ts                    verify mode: derive Arc address from BORROWER_PRIVATE_KEY
 *                                           and confirm it matches the pinned borrower wallet
 *   tsx src/agent/cli.ts concordium-verify  verify mode: prove BORROWING_AGENT_CONCORDIUM_PRIVATE_KEY
 *                                           controls the pinned Concordium account (live GRPC read)
 *   tsx src/agent/cli.ts concordium-transfer-self
 *                                           submit a harmless 1-microCCD self-transfer and wait
 *                                           for finalization (live transaction)
 *   tsx src/agent/cli.ts concordium-check <hash>
 *                                           resume confirmation for a known hash (read-only,
 *                                           never resubmits)
 *   tsx src/agent/cli.ts concordium-binding [ --live ]
 *                                           borrower CIS-8 binding: dry-run presentation by
 *                                           default; --live broadcasts after operator approval
 *   tsx src/agent/cli.ts workflow [ --live ] [ --principal-usdc N ]
 *                                           autonomous borrowing workflow over real MCP
 *                                           connections; dry-run stops at the signing gate
 *
 * Prints addresses, hashes, credential counts, and receipt status only.
 * Private keys are never printed, logged, or included in errors.
 */
import { readFileSync } from "node:fs";
import { ChannelCredentials } from "@grpc/grpc-js";
import { GrpcTransport } from "@protobuf-ts/grpc-transport";
import { AccountAddress, ConcordiumGRPCClient } from "@concordium/web-sdk";
import { confirmTransaction, loadBorrowerAccount, submitPrepared } from "./borrowerSigner.js";
import {
  BORROWER_CONCORDIUM_ACCOUNT,
  checkFinalization,
  deriveVerifyKeyHex,
  getBorrowerGrpcClient,
  loadBorrowerConcordiumKey,
  submitSelfTransfer,
  verifyKeyControlsAccount,
} from "./concordiumBorrowerSigner.js";
import { CONCORDIUM_TESTNET_POLICY } from "../concordium/config.js";
import { submitBorrowerBinding } from "./concordiumBinding.js";
import { MAX_BORROW_RAW, runBorrowerWorkflow } from "./workflow.js";

function fail(message: string): never {
  console.error(`[borrower-agent] ${message}`);
  process.exit(1);
}

async function concordiumVerify(): Promise<void> {
  const key = loadBorrowerConcordiumKey();
  const verifyKey = deriveVerifyKeyHex(key);
  const transport = new GrpcTransport({
    host: `${CONCORDIUM_TESTNET_POLICY.grpcHost}:${CONCORDIUM_TESTNET_POLICY.grpcPort}`,
    channelCredentials: ChannelCredentials.createSsl(),
  });
  const client = new ConcordiumGRPCClient(transport);
  const info = await client.getAccountInfo(AccountAddress.fromBase58(BORROWER_CONCORDIUM_ACCOUNT));
  const credentialCount = Object.keys(info.accountCredentials).length;
  const match = await verifyKeyControlsAccount(info);
  console.log(`[borrower-agent] concordium account ${BORROWER_CONCORDIUM_ACCOUNT}`);
  console.log(`[borrower-agent] on-chain credentials: ${credentialCount}, derived verify key: ${verifyKey}`);
  if (!match) {
    fail("loaded Concordium key does NOT control the pinned account");
  }
  console.log("[borrower-agent] concordium-verify: key controls the pinned account.");
  process.exit(0);
}

async function main(): Promise<void> {
  const [, , file] = process.argv;
  if (file === "concordium-verify") {
    await concordiumVerify();
    return;
  }
  if (file === "concordium-transfer-self") {
    const receipt = await submitSelfTransfer();
    console.log(`[borrower-agent] concordium transfer ${receipt.hash} finalized=${receipt.finalized} outcome=${receipt.outcome}`);
    if (receipt.outcome !== "success") {
      fail(`concordium self-transfer did not succeed: ${receipt.outcome}`);
    }
    process.exit(0);
  }
  if (file === "concordium-check") {
    const hash = process.argv[3];
    if (typeof hash !== "string" || hash === "") {
      fail("concordium-check needs a transaction hash argument");
    }
    const check = await checkFinalization(getBorrowerGrpcClient(), hash);
    console.log(`[borrower-agent] concordium check ${hash} state=${check.state} ${check.detail}`);
    if (check.receipt !== undefined) {
      console.log(`[borrower-agent] outcome=${check.receipt.outcome}`);
    }
    process.exit(0);
  }
  if (file === "workflow") {
    const live = process.argv.includes("--live");
    const principalFlag = process.argv.indexOf("--principal-usdc");
    let principalRaw: bigint | undefined;
    if (principalFlag !== -1) {
      const raw = process.argv[principalFlag + 1];
      if (raw === undefined || !/^\d+$/.test(raw) || BigInt(raw) <= 0n) {
        fail("--principal-usdc needs a positive integer (whole USDC)");
      }
      principalRaw = BigInt(raw) * 1_000_000n;
      if (principalRaw > MAX_BORROW_RAW) {
        fail(`--principal-usdc exceeds the ${MAX_BORROW_RAW / 1_000_000n} USDC safety cap`);
      }
    }
    const summary = await runBorrowerWorkflow(live ? { live: true, principalRaw } : { principalRaw });
    if (!summary.broadcast) {
      console.log("[borrower-agent] workflow complete: dry-run, nothing broadcast.");
    }
    process.exit(0);
  }
  if (file === "concordium-binding") {
    const live = process.argv.includes("--live");
    const result = await submitBorrowerBinding(live ? { live: true } : {});
    const e = result.effects;
    console.log("[borrower-agent] borrower CIS-8 binding effects:");
    console.log(`  account:        ${e.account}`);
    console.log(`  key:            ${e.namespace} / ${e.keyType} -> ${e.wallet}`);
    console.log(`  proof:          ${e.proofScheme}, signature ${e.signature.slice(0, 18)}... (${e.signature.length / 2 - 1} bytes)`);
    console.log(`  target:         ${e.target} ${e.entrypoint} (${e.paramBytes} param bytes)`);
    console.log(`  existing:       ${e.existingBinding}`);
    console.log(`  nonce:          ${e.nonce} (re-read at broadcast)`);
    console.log(`  energy:         used ${e.energyUsed} NRG, max ${e.maxEnergy} NRG; simulation ${e.simulation}`);
    if (result.broadcast) {
      console.log(`[borrower-agent] broadcast ${result.receipt.hash} finalized=${result.receipt.finalized} outcome=${result.receipt.outcome}`);
      if (result.receipt.outcome !== "success") {
        fail(`binding broadcast did not succeed: ${result.receipt.outcome}`);
      }
    } else {
      console.log("[borrower-agent] DRY RUN — nothing broadcast. Re-run with --live after operator approval.");
    }
    process.exit(0);
  }
  let account;
  try {
    account = loadBorrowerAccount();
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  console.log(`[borrower-agent] verified identity ${account.address} (agent 1 borrower)`);
  if (!file) {
    console.log("[borrower-agent] verify-only mode: key present and identity matches.");
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    fail(`cannot read prepared payload at ${file}`);
  }
  const payload = parsed as { to?: unknown; calldata?: unknown; data?: unknown; value?: unknown };
  const calldata = payload.calldata ?? payload.data;
  if (typeof payload.to !== "string" || typeof calldata !== "string") {
    fail("prepared payload must carry string 'to' and 'calldata' (or 'data') fields");
  }
  const hash = await submitPrepared({
    to: payload.to,
    calldata,
    value: typeof payload.value === "string" ? payload.value : "0",
  });
  console.log(`[borrower-agent] submitted ${hash}`);
  const receipt = await confirmTransaction(hash);
  console.log(`[borrower-agent] confirmed status=${receipt.status} block=${receipt.blockNumber}`);
  if (receipt.status !== "success") {
    fail(`transaction ${hash} reverted on-chain`);
  }
}

main().catch((error: unknown) => {
  fail(error instanceof Error ? error.message : String(error));
});
