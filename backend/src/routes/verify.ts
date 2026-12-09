/**
 * POST /verify/borrower — public borrower identity verification.
 *
 * Thin HTTP delegate over the shared getBorrowerTrust query (the same
 * verifier the MCP tool uses — no parallel verification system). The
 * complete B1-B9 verdict plus the Concordium cross-check pass through
 * untouched; this layer adds only public-endpoint hardening:
 *
 * - Input shape validation before any external call.
 * - SSRF protection: Agent Card fetches are restricted to the pinned
 *   raw.githubusercontent.com host (the on-chain URL itself is never
 *   user-supplied). Redirect rejection, HTTPS enforcement, pinned-path
 *   rules, and response-size limits come from the verifier unchanged.
 * - Abuse protection: per-IP rate limiting, a small concurrency cap,
 *   and a 25 s request budget. The shared cross-check cache is reused
 *   via getBorrowerTrust defaults.
 * - Safe errors: 4xx/5xx bodies are static strings; nothing internal
 *   (stacks, credentials, env) ever leaves the process.
 *
 * No authentication: this endpoint is public by design and never sees
 * the MCP bearer token.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { BorrowerDependencies } from "valen-verifier";
import { RpcError } from "../lib/rpc.js";
import { ValidationError } from "../lib/format.js";
import { getBorrowerTrust, liveBorrowerDeps, type BorrowerTrustResult } from "../lib/queries/borrowerTrust.js";

export const VERIFY_BUDGET_MS = 25000;
export const VERIFY_RATE_LIMIT_MAX = 30;
export const VERIFY_RATE_LIMIT_WINDOW_MS = 60000;
export const VERIFY_MAX_CONCURRENT = 4;
export const VERIFY_MAX_IPS_TRACKED = 10000;
const MAX_PUBLIC_KEY_CHARS = 2048;

/** Hosts an on-chain agent card may be fetched from. Nothing else. */
const CARD_ALLOWED_HOSTS = new Set(["raw.githubusercontent.com"]);

export interface VerifyBorrowerInput {
  readonly wallet: string;
  readonly publicKey: string;
}

export class VerifyTimeoutError extends Error {
  constructor() {
    super("verification timed out");
    this.name = "VerifyTimeoutError";
  }
}

/**
 * Validate the request shape before any external call. Mirrors the MCP
 * tool's contract (0x wallet, 65-byte 04-prefixed or 64-byte bare key)
 * without duplicating semantic checks (checksum, on-curve, derivation),
 * which stay in the verifier's B2.
 */
export function validateVerifyInput(body: unknown): VerifyBorrowerInput {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ValidationError("Request body must be JSON with wallet and publicKey.");
  }
  const record = body as Record<string, unknown>;
  if (typeof record["wallet"] !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(record["wallet"])) {
    throw new ValidationError("Invalid wallet: expected 0x plus 40 hex chars.");
  }
  if (typeof record["publicKey"] !== "string" || record["publicKey"].trim() === "") {
    throw new ValidationError("publicKey is required.");
  }
  const publicKey = record["publicKey"].trim();
  if (publicKey.length > MAX_PUBLIC_KEY_CHARS) {
    throw new ValidationError("publicKey is too long.");
  }
  const bare = publicKey.startsWith("0x") || publicKey.startsWith("0X") ? publicKey.slice(2) : publicKey;
  const shapeOk =
    /^[0-9a-fA-F]+$/.test(bare) &&
    (bare.length === 128 || (bare.length === 130 && bare.toLowerCase().startsWith("04")));
  if (!shapeOk) {
    throw new ValidationError("publicKey must be 65-byte 04-prefixed or 64-byte bare hex.");
  }
  return { wallet: record["wallet"], publicKey };
}

/**
 * Card fetch with an SSRF host allowlist. The URL still comes verbatim
 * from chain state and still flows through the verifier's own pinned-URL
 * policy, redirect rejection, and bounded body reader — this wrapper adds
 * only the host restriction. Violations throw, which the verifier records
 * as an INCONCLUSIVE card row (never a pass).
 */
export async function restrictedCardFetch(url: string, init?: RequestInit): Promise<Response> {
  let hostname = "";
  try {
    hostname = new URL(url).hostname.toLowerCase();
  } catch {
    throw new Error("card URL is not a valid URL");
  }
  if (!CARD_ALLOWED_HOSTS.has(hostname)) {
    throw new Error(`card host not permitted: ${hostname.slice(0, 80)}`);
  }
  return fetch(url, init);
}

/** Best-effort client identity for rate limiting (XFF-first behind Render's proxy). */
export function clientIp(req: FastifyRequest): string {
  const forwarded = req.headers["x-forwarded-for"];
  const first = Array.isArray(forwarded) ? forwarded[0] : (forwarded ?? "").split(",")[0];
  const trimmed = (first ?? "").trim();
  return trimmed !== "" ? trimmed : (req.ip ?? "unknown");
}

export interface RateLimiterOptions {
  readonly maxRequests?: number;
  readonly windowMs?: number;
  readonly maxTrackedIps?: number;
  readonly now?: () => number;
}

/** Fixed-window per-IP limiter with expiry sweep and a tracked-IP cap. */
export class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();
  private readonly maxRequests: number;
  private readonly windowMs: number;
  private readonly maxTrackedIps: number;
  private readonly now: () => number;

  constructor(options: RateLimiterOptions = {}) {
    this.maxRequests = options.maxRequests ?? VERIFY_RATE_LIMIT_MAX;
    this.windowMs = options.windowMs ?? VERIFY_RATE_LIMIT_WINDOW_MS;
    this.maxTrackedIps = options.maxTrackedIps ?? VERIFY_MAX_IPS_TRACKED;
    this.now = options.now ?? Date.now;
  }

  take(ip: string): { allowed: boolean; retryAfterSec: number } {
    const at = this.now();
    for (const [key, entry] of this.hits) {
      if (entry.resetAt <= at) this.hits.delete(key);
    }
    const entry = this.hits.get(ip);
    if (entry === undefined) {
      this.hits.set(ip, { count: 1, resetAt: at + this.windowMs });
      while (this.hits.size > this.maxTrackedIps) {
        const oldest = this.hits.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.hits.delete(oldest);
      }
      return { allowed: true, retryAfterSec: 0 };
    }
    if (entry.count >= this.maxRequests) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - at) / 1000)) };
    }
    entry.count += 1;
    return { allowed: true, retryAfterSec: 0 };
  }
}

/** Tiny non-blocking semaphore: tryAcquire fails fast when full. */
export class Semaphore {
  private active = 0;

  constructor(private readonly max: number) {}

  tryAcquire(): boolean {
    if (this.active >= this.max) return false;
    this.active += 1;
    return true;
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
  }
}

/**
 * Race a task against the request budget. Note the loser keeps running
 * in the background (in-flight RPC/gRPC calls cannot be cancelled) —
 * the response is what the budget bounds.
 */
export function withBudget<T>(task: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new VerifyTimeoutError()), ms);
  });
  return Promise.race([task, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

/**
 * Dependencies for the endpoint: caller transports when tests inject
 * them, live otherwise — but the card fetch is ALWAYS the SSRF
 * wrapper, so no caller can reach the global fetch path.
 */
export function buildVerifyDeps(overrides?: BorrowerDependencies): BorrowerDependencies {
  return { ...(overrides ?? liveBorrowerDeps()), fetchFn: restrictedCardFetch };
}

/** Static per-check phrases. Kept in parity with the MCP trust summary. */
const CHECK_SUMMARY: Record<string, string> = {
  "B1-chain-id": "wrong chain",
  "B2-key-derivation": "key or wallet invalid",
  "B3-cis8-binding": "no active CIS-8 binding for this key",
  "B4-reverse-lookup": "key resolves to no agent",
  "B5-agent-record": "agent record mismatch or inactive",
  "B6-agent-card": "agent card hash or badge mismatch",
  "B6-card-badge": "agent card badge mismatch",
  "B7-agent-registry": "wallet not a registered authorized agent",
  "B9-toctou": "on-chain record changed during verification",
};

/**
 * One-line verdict summary from check outcomes only. Never changes any
 * verdict: `verified`, `not verified: <check> — <static reason>`, or
 * `inconclusive: <check> could not be read; retry`.
 */
export function summarizeVerify(verdict: BorrowerTrustResult): string {
  if (verdict.verifiedBorrower) return "verified";
  const checks = [...verdict.identity.checks, ...verdict.valenAgent.checks];
  const failed = checks.find((check) => check.verdict !== "PASS");
  if (failed === undefined) return "not verified: incomplete verification";
  if (failed.verdict === "INCONCLUSIVE") return `inconclusive: ${failed.name} could not be read; retry`;
  const reason = CHECK_SUMMARY[failed.name] ?? "check failed";
  return `not verified: ${failed.name} — ${reason}`;
}

export interface VerifyRouteOptions {
  readonly deps?: BorrowerDependencies;
  readonly budgetMs?: number;
  readonly limiter?: RateLimiter;
  readonly semaphore?: Semaphore;
}

export async function verifyRoutes(app: FastifyInstance, options: VerifyRouteOptions = {}): Promise<void> {
  const limiter = options.limiter ?? new RateLimiter();
  const semaphore = options.semaphore ?? new Semaphore(VERIFY_MAX_CONCURRENT);
  const budgetMs = options.budgetMs ?? VERIFY_BUDGET_MS;

  app.post("/verify/borrower", async (req, reply) => {
    const limited = limiter.take(clientIp(req));
    if (!limited.allowed) {
      return reply
        .code(429)
        .header("retry-after", String(limited.retryAfterSec))
        .send({ error: "Rate limit exceeded. Retry shortly." });
    }
    let input: VerifyBorrowerInput;
    try {
      input = validateVerifyInput(req.body);
    } catch (error) {
      if (error instanceof ValidationError) {
        return reply.code(400).send({ error: error.message });
      }
      throw error;
    }
    if (!semaphore.tryAcquire()) {
      return reply.code(503).send({ error: "Verification busy. Retry shortly." });
    }
    try {
      const verdict = await withBudget(
        getBorrowerTrust({ wallet: input.wallet, publicKey: input.publicKey }, buildVerifyDeps(options.deps), {
          includeCrossCheck: true,
        }),
        budgetMs
      );
      return { input, ...verdict, summary: summarizeVerify(verdict) };
    } catch (error) {
      if (error instanceof VerifyTimeoutError) {
        return reply.code(504).send({ error: "Verification timed out. Retry shortly." });
      }
      if (error instanceof RpcError) {
        return reply.code(error.statusCode).send({ error: "Verification unavailable. Retry shortly." });
      }
      req.log.error(`verify/borrower failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`);
      return reply.code(502).send({ error: "Verification unavailable. Retry shortly." });
    } finally {
      semaphore.release();
    }
  });
}
