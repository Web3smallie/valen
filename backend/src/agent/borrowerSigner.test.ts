/**
 * Offline tests for the borrower-agent signer. Keys are generated
 * ephemerally with generatePrivateKey() — no real or fixture key
 * material appears anywhere. Nothing here broadcasts: submit/confirm
 * paths stay live-only by design (see runbook verification steps).
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, afterEach } from "vitest";
import { getAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BORROWER_ARC_WALLET } from "../concordium/borrowerBinding.js";
import {
  EXPECTED_BORROWER_WALLET,
  BorrowerKeyError,
  BorrowerSubmissionError,
  loadBorrowerAccount,
  resolveBorrowerAccount,
  validatePrepared,
} from "./borrowerSigner.js";
import { USDC_ADDRESS, contracts } from "../config/contracts.js";

const originalKey = process.env.BORROWER_PRIVATE_KEY;

afterEach(() => {
  if (originalKey === undefined) {
    delete process.env.BORROWER_PRIVATE_KEY;
  } else {
    process.env.BORROWER_PRIVATE_KEY = originalKey;
  }
});

describe("resolveBorrowerAccount", () => {
  it("accepts a key whose derived address matches the pin", () => {
    const key = generatePrivateKey();
    const expected = privateKeyToAccount(key).address;
    expect(resolveBorrowerAccount(key, expected).address).toBe(expected);
  });

  it("refuses a key deriving any other address, without leaking the key", () => {
    const key = generatePrivateKey();
    let message = "";
    try {
      resolveBorrowerAccount(key);
      expect.unreachable("expected BorrowerKeyError");
    } catch (error) {
      expect(error).toBeInstanceOf(BorrowerKeyError);
      message = (error as Error).message;
    }
    expect(message).toContain("refusing to use the wrong identity");
    expect(message).not.toContain(key.slice(2, 12));
    expect(message).not.toContain(key);
  });

  it("rejects malformed key material", () => {
    for (const bad of ["", "0x123", "not-hex-at-all", "0xzzzz"]) {
      expect(() => resolveBorrowerAccount(bad)).toThrow(BorrowerKeyError);
    }
  });

  it("tolerates pasted surrounding whitespace", () => {
    const key = generatePrivateKey();
    const expected = privateKeyToAccount(key).address;
    expect(resolveBorrowerAccount(`  ${key}\r\n`, expected).address).toBe(expected);
  });
});

describe("loadBorrowerAccount", () => {
  it("refuses when BORROWER_PRIVATE_KEY is unset", () => {
    delete process.env.BORROWER_PRIVATE_KEY;
    expect(() => loadBorrowerAccount()).toThrow(/not set/);
  });

  it("wires env key material through the identity guard", () => {
    process.env.BORROWER_PRIVATE_KEY = generatePrivateKey();
    expect(() => loadBorrowerAccount()).toThrow(/wrong identity/);
  });
});

describe("borrower wallet pin", () => {
  it("matches the Concordium binding's pinned borrower wallet", () => {
    expect(getAddress(EXPECTED_BORROWER_WALLET)).toBe(getAddress(BORROWER_ARC_WALLET));
  });
});

describe("validatePrepared", () => {
  const good = { to: contracts.loanRegistry, calldata: "0x1234", value: "0" };

  it("accepts protocol targets (registry, router, USDC)", () => {
    for (const to of [contracts.loanRegistry, contracts.revenueRouter, USDC_ADDRESS]) {
      expect(validatePrepared({ ...good, to }).to).toBe(to);
    }
  });

  it("refuses off-allowlist targets", () => {
    expect(() => validatePrepared({ ...good, to: "0x1111111111111111111111111111111111111111" })).toThrow(
      BorrowerSubmissionError
    );
  });

  it("refuses malformed fields", () => {
    expect(() => validatePrepared({ ...good, to: "0x123" })).toThrow(BorrowerSubmissionError);
    expect(() => validatePrepared({ ...good, calldata: "0xzz" })).toThrow(BorrowerSubmissionError);
    expect(() => validatePrepared({ ...good, value: "-1" })).toThrow(BorrowerSubmissionError);
  });
});

describe("personalSignRaw / signBorrowerArcMessage", () => {
  it("produces a 65-byte signature recovering to the signer wallet", async () => {
    const { recoverMessageAddress } = await import("viem");
    const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
    const { personalSignRaw } = await import("./borrowerSigner.js");
    const account = privateKeyToAccount(generatePrivateKey());
    const messageHex = "0xdeadbeef";
    const signature = await personalSignRaw(account, messageHex);
    expect(signature).toMatch(/^0x[0-9a-fA-F]{130}$/);
    const recovered = await recoverMessageAddress({ message: { raw: messageHex as `0x${string}` }, signature });
    expect(recovered.toLowerCase()).toBe(account.address.toLowerCase());
  });

  it("rejects empty and malformed message hex before touching keys", async () => {
    const { personalSignRaw, signBorrowerArcMessage } = await import("./borrowerSigner.js");
    const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
    const account = privateKeyToAccount(generatePrivateKey());
    for (const bad of ["", "0xzz", "0xabc"]) {
      await expect(personalSignRaw(account, bad)).rejects.toThrow(/non-empty even-length hex/);
      await expect(signBorrowerArcMessage(bad)).rejects.toThrow(/non-empty even-length hex/);
    }
  });

  it("refuses to sign with the wrong identity", async () => {
    const { signBorrowerArcMessage } = await import("./borrowerSigner.js");
    const { generatePrivateKey } = await import("viem/accounts");
    process.env.BORROWER_PRIVATE_KEY = generatePrivateKey();
    await expect(signBorrowerArcMessage("0xdeadbeef")).rejects.toThrow(/wrong identity/);
  });
});

describe("key hygiene", () => {
  it("backend .gitignore keeps .env out of git", () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const ignore = readFileSync(join(dir, "..", "..", ".gitignore"), "utf8");
    expect(ignore.split(/\r?\n/).map((line) => line.trim())).toContain(".env");
  });

  it("no MCP server source imports the agent signer or names the borrower key", () => {
    const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "mcp");
    const offenders: string[] = [];
    const walk = (current: string): void => {
      for (const entry of readdirSync(current, { withFileTypes: true })) {
        const full = join(current, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile() && entry.name.endsWith(".ts")) {
          const text = readFileSync(full, "utf8");
          if (text.includes("agent/borrowerSigner") || text.includes("BORROWER_PRIVATE_KEY")) {
            offenders.push(full);
          }
        }
      }
    };
    walk(dir);
    expect(offenders).toEqual([]);
  });
});
