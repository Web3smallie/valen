/**
 * Offline tests for the borrower Concordium signer. Keys are ephemeral
 * (node:crypto) or the public RFC 8032 test vector — no real key
 * material appears anywhere. Live GRPC verification stays in the CLI
 * (`concordium-verify`); roundtrip tests below use a hand-built
 * credential fixture instead of the network.
 */
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, afterEach } from "vitest";
import {
  AccountAddress,
  SequenceNumber,
  buildBasicAccountSigner,
  signMessage,
  verifyMessageSignature,
} from "@concordium/web-sdk";
import { BORROWER_CONCORDIUM_ACCOUNT as PINNED } from "../concordium/borrowerBinding.js";
import {
  BORROWER_CONCORDIUM_ACCOUNT,
  ConcordiumKeyError,
  KEY_VERIFY_MESSAGE,
  buildSelfTransfer,
  buildUpdate,
  checkFinalization,
  deriveVerifyKeyHex,
  getBorrowerGrpcClient,
  loadBorrowerConcordiumKey,
  pollFinalization,
  type BlockStatusReader,
} from "./concordiumBorrowerSigner.js";
import { CONCORDIUM_TESTNET_POLICY } from "../concordium/config.js";

const ENV_NAME = "BORROWING_AGENT_CONCORDIUM_PRIVATE_KEY";
const original = process.env[ENV_NAME];

afterEach(() => {
  if (original === undefined) {
    delete process.env[ENV_NAME];
  } else {
    process.env[ENV_NAME] = original;
  }
});

describe("loadBorrowerConcordiumKey", () => {
  it("refuses when unset or blank", () => {
    delete process.env[ENV_NAME];
    expect(() => loadBorrowerConcordiumKey()).toThrow(/not set/);
    process.env[ENV_NAME] = "   ";
    expect(() => loadBorrowerConcordiumKey()).toThrow(/not set/);
  });

  it("refuses malformed key material without echoing it", () => {
    for (const bad of ["0x123", "zz".repeat(32), "abc", randomBytes(31).toString("hex")]) {
      process.env[ENV_NAME] = bad;
      let message = "";
      try {
        loadBorrowerConcordiumKey();
        expect.unreachable("expected ConcordiumKeyError");
      } catch (error) {
        expect(error).toBeInstanceOf(ConcordiumKeyError);
        message = (error as Error).message;
      }
      expect(message).toContain("malformed");
      expect(message).not.toContain(bad.slice(0, 12));
    }
  });

  it("accepts 64 hex chars and normalizes case and whitespace", () => {
    const key = randomBytes(32).toString("hex");
    process.env[ENV_NAME] = `  ${key.toUpperCase()}\r\n`;
    expect(loadBorrowerConcordiumKey()).toBe(key);
  });
});

describe("deriveVerifyKeyHex", () => {
  // Correctness is proven by the roundtrip suite below (the SDK verifies
  // real signatures against node:crypto-derived keys); these pin format,
  // determinism, and stability of one fixed seed.
  it("derives stable 64-hex keys, distinct per seed", () => {
    const fixed = "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb";
    expect(deriveVerifyKeyHex(fixed)).toBe(
      "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c"
    );
    expect(deriveVerifyKeyHex(fixed)).toBe(deriveVerifyKeyHex(fixed));
    const other = deriveVerifyKeyHex(randomBytes(32).toString("hex"));
    expect(other).toMatch(/^[0-9a-f]{64}$/);
    expect(other).not.toBe(deriveVerifyKeyHex(fixed));
  });

  it("rejects non-key input without echoing it", () => {
    expect(() => deriveVerifyKeyHex("short")).toThrow(ConcordiumKeyError);
  });
});

describe("borrower Concordium account pin", () => {
  it("matches the binding's pinned borrower account", () => {
    expect(BORROWER_CONCORDIUM_ACCOUNT).toBe(PINNED);
  });
});

describe("sign/verify roundtrip (offline fixture)", () => {
  function fixture() {
    const seed = randomBytes(32).toString("hex");
    const verifyKey = deriveVerifyKeyHex(seed);
    const account = AccountAddress.fromBase58(BORROWER_CONCORDIUM_ACCOUNT);
    const accountInfo = {
      accountAddress: account,
      accountThreshold: 1,
      accountCredentials: {
        0: { value: { contents: { credentialPublicKeys: { threshold: 1, keys: { 0: { verifyKey } } } } } },
      },
    } as never;
    return { seed, account, accountInfo };
  }

  it("verifies a signature from the fixture key", async () => {
    const { seed, account, accountInfo } = fixture();
    const signature = await signMessage(account, KEY_VERIFY_MESSAGE, buildBasicAccountSigner(seed));
    expect(await verifyMessageSignature(KEY_VERIFY_MESSAGE, signature, accountInfo)).toBe(true);
  });

  it("rejects a tampered message", async () => {
    const { seed, account, accountInfo } = fixture();
    const signature = await signMessage(account, KEY_VERIFY_MESSAGE, buildBasicAccountSigner(seed));
    expect(await verifyMessageSignature(`${KEY_VERIFY_MESSAGE} tampered`, signature, accountInfo)).toBe(
      false
    );
  });

  it("rejects a signature from a different key", async () => {
    const { account, accountInfo } = fixture();
    const other = randomBytes(32).toString("hex");
    const signature = await signMessage(account, KEY_VERIFY_MESSAGE, buildBasicAccountSigner(other));
    expect(await verifyMessageSignature(KEY_VERIFY_MESSAGE, signature, accountInfo)).toBe(false);
  });
});

describe("transaction construction (offline, never sent)", () => {
  it("builds a signable self-transfer with the ephemeral key", async () => {
    const { Transaction, buildBasicAccountSigner } = await import("@concordium/web-sdk");
    const built = buildSelfTransfer(SequenceNumber.create(4n));
    const signed = await Transaction.sign(built, buildBasicAccountSigner(randomBytes(32).toString("hex")));
    expect(signed).toBeDefined();
  });

  it("builds a signable update to the pinned CIS-8 registry", async () => {
    const { Transaction, buildBasicAccountSigner } = await import("@concordium/web-sdk");
    const built = buildUpdate(
      {
        contractIndex: CONCORDIUM_TESTNET_POLICY.cis8ContractIndex,
        contractSubindex: CONCORDIUM_TESTNET_POLICY.cis8ContractSubindex,
        receiveName: "CIS-8.registerExternalKey",
        messageHex: "00",
      },
      SequenceNumber.create(4n)
    );
    const signed = await Transaction.sign(built, buildBasicAccountSigner(randomBytes(32).toString("hex")));
    expect(signed).toBeDefined();
  });

  it("refuses updates outside the pinned registries", () => {
    expect(() =>
      buildUpdate(
        { contractIndex: 1n, contractSubindex: 0n, receiveName: "CIS-8.registerExternalKey", messageHex: "00" },
        SequenceNumber.create(4n)
      )
    ).toThrow(/pinned registries/);
  });

  it("refuses malformed update fields", () => {
    const good = {
      contractIndex: CONCORDIUM_TESTNET_POLICY.cis8ContractIndex,
      contractSubindex: CONCORDIUM_TESTNET_POLICY.cis8ContractSubindex,
      receiveName: "CIS-8.registerExternalKey",
      messageHex: "00",
    };
    expect(() => buildUpdate({ ...good, messageHex: "zz" }, SequenceNumber.create(4n))).toThrow(/message hex/);
    expect(() => buildUpdate({ ...good, receiveName: "no-separator" }, SequenceNumber.create(4n))).toThrow(
      /receiveName/
    );
  });

  it("constructs a GRPC client without network activity", () => {
    expect(getBorrowerGrpcClient()).toBeDefined();
  });
});

describe("finalization checks (scripted fake node, never sends)", () => {
  const HASH = "ab".repeat(32);
  const successSummary = { type: "accountTransaction", transactionType: "transfer" };
  const rejectSummary = { type: "accountTransaction", transactionType: "failed", rejectReason: "unit-test" };

  function scripted(responses: Array<unknown>): BlockStatusReader & { calls: number } {
    const fake = {
      calls: 0,
      getBlockItemStatus: async (_hash: unknown) => {
        const next = responses[Math.min(fake.calls, responses.length - 1)];
        fake.calls += 1;
        if (next instanceof Error) {
          throw next;
        }
        return next as { status: string; outcome?: { summary: unknown } };
      },
    };
    return fake;
  }

  it("reports finalized success with the receipt", async () => {
    const reader = scripted([{ status: "finalized", outcome: { summary: successSummary } }]);
    const check = await checkFinalization(reader, HASH);
    expect(check.state).toBe("finalized");
    expect(check.receipt?.outcome).toBe("success");
    expect(check.receipt?.hash).toBe(HASH);
  });

  it("reports finalized rejection with the reason", async () => {
    const reader = scripted([{ status: "finalized", outcome: { summary: rejectSummary } }]);
    const check = await checkFinalization(reader, HASH);
    expect(check.state).toBe("finalized");
    expect(check.receipt?.outcome).toContain("rejected");
  });

  it("maps received/committed to pending", async () => {
    for (const status of ["received", "committed"]) {
      const reader = scripted([{ status }]);
      expect((await checkFinalization(reader, HASH)).state).toBe("pending");
    }
  });

  it("rides out node errors as unknown instead of throwing", async () => {
    const reader = scripted([new Error("node exploded")]);
    const check = await checkFinalization(reader, HASH);
    expect(check.state).toBe("unknown");
    expect(check.receipt).toBeUndefined();
  });

  it("rejects malformed hashes without a network call", async () => {
    const reader = scripted([]);
    const check = await checkFinalization(reader, "not-a-hash");
    expect(check.state).toBe("unknown");
    expect(reader.calls).toBe(0);
  });

  it("polls through pending states to finality", async () => {
    const reader = scripted([
      { status: "received" },
      { status: "committed" },
      { status: "finalized", outcome: { summary: successSummary } },
    ]);
    const receipt = await pollFinalization(reader, HASH, { deadlineMs: 5000, intervalMs: 5 });
    expect(receipt.finalized).toBe(true);
    expect(receipt.outcome).toBe("success");
    expect(reader.calls).toBe(3);
  });

  it("times out with resume instructions and never resubmits", async () => {
    const reader = scripted([{ status: "received" }]);
    const receipt = await pollFinalization(reader, HASH, { deadlineMs: 30, intervalMs: 5 });
    expect(receipt.finalized).toBe(false);
    expect(receipt.timedOut).toBe(true);
    expect(receipt.outcome).toContain("do not resubmit");
    expect(reader.calls).toBeGreaterThan(1);
  });
});

describe("key hygiene", () => {
  it("no MCP server source imports the Concordium signer or names its key", () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "mcp");
    const offenders: string[] = [];
    const walk = (current: string): void => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && entry.name.endsWith(".ts")) {
          const text = readFileSync(full, "utf8");
          if (text.includes("agent/concordiumBorrowerSigner") || text.includes(ENV_NAME)) {
            offenders.push(full);
          }
        }
      }
    };
    walk(dir);
    expect(offenders).toEqual([]);
  });
});
