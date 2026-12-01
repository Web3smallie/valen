/**
 * Minimal read-only JSON-RPC client for Concordium's hosted Agent Registry
 * MCP service (testnet). Used ONLY as an informational cross-check inside
 * borrower-trust verification: hosted data is untrusted evidence and can
 * never influence `verifiedBorrower`.
 *
 * Proven wire shape (no MCP SDK needed): plain HTTPS POST of a JSON-RPC
 * request returns a JSON-RPC response whose `result.content[0].text` is
 * itself a JSON string. No authentication.
 *
 * Safety rules enforced here:
 * - Read-only tools only: check_badge, owner_of_key,
 *   agent_by_external_reference. Builders are never called.
 * - Strict overall deadline (3 s) per tool call, covering the initial
 *   request, one HTTP 429 retry, the Retry-After wait, body reading, and
 *   parsing. The retry runs only when its wait plus a fresh attempt fit
 *   the remaining budget; otherwise the call fails immediately without
 *   extending the deadline. Retry-After is capped at 5 s and further
 *   limited by the remaining budget.
 * - Response bodies over MAX_RESPONSE_BYTES are rejected whole; nothing
 *   is retained from them.
 * - Strict parsing: only known fields with validated types/shapes are
 *   extracted. Unexpected fields are ignored; wrong types fail the call.
 *   No hosted string is ever executed, interpolated into instructions,
 *   or trusted — retained scalars are compared, never narrated.
 * - This module never throws for hosted/transport problems: every
 *   outcome is a `HostedCallResult`. Only programmer errors throw.
 */
export const CONCORDIUM_MCP_URL = 'https://agent-registry-mcp.concordium.com/mcp';
export const CONCORDIUM_MCP_NETWORK = 'testnet';

/**
 * Overall deadline per tool call in ms: request, 429 wait, retry, body
 * read, and parse must all complete inside it. Never extended.
 */
export const CALL_TIMEOUT_MS = 3000;
/** Largest response body accepted; larger bodies fail as oversized. */
export const MAX_RESPONSE_BYTES = 256 * 1024;
/** Upper bound honored from a 429 Retry-After header (seconds). */
export const MAX_RETRY_AFTER_S = 5;

export type HostedFailureKind =
  | 'timeout'
  | 'rate_limited'
  | 'transport'
  | 'oversized'
  | 'malformed'
  | 'hosted_error';

export interface HostedFailure {
  readonly kind: HostedFailureKind;
  /** Short, backend-authored explanation. Never hosted text. */
  readonly detail: string;
}

export type HostedCallResult<T> =
  | { readonly status: 'ok'; readonly data: T; readonly readAt: string }
  | { readonly status: 'skipped'; readonly reason: string }
  | { readonly status: 'failed'; readonly failure: HostedFailure; readonly readAt: string };

export interface McpCallOptions {
  readonly fetchFn?: typeof fetch;
  readonly timeoutMs?: number;
}

export interface CheckedBadge {
  readonly tokenId: string | null;
  readonly ownerAccount: string | null;
  readonly status: string | null;
  readonly metadataHashHex: string | null;
  readonly badgeValid: boolean | null;
}

export interface KeyOwner {
  readonly ownerAccount: string | null;
  readonly status: string | null;
}

export interface ExtRefAgent {
  readonly tokenId: string | null;
  readonly ownerAccount: string | null;
  readonly status: string | null;
  readonly metadataHashHex: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asDecimalId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return String(value);
  }
  if (typeof value === 'string' && /^[0-9]+$/.test(value)) {
    return value.replace(/^0+(?=[0-9])/, '');
  }
  return null;
}

function asAccount(value: unknown): string | null {
  // Concordium base58 account addresses: 50 chars, no 0/O/I/l.
  if (typeof value === 'string' && /^[1-9A-HJ-NP-Za-km-z]{50}$/.test(value)) {
    return value;
  }
  return null;
}

function asStatus(value: unknown): string | null {
  return value === 'Active' || value === 'Revoked' ? value : null;
}

function asHash(value: unknown): string | null {
  if (typeof value === 'string' && /^[0-9a-fA-F]{64}$/.test(value)) {
    return value.toLowerCase();
  }
  return null;
}

function required<T>(value: T | null, field: string): T {
  if (value === null) {
    throw new Error(`invalid ${field}`);
  }
  return value;
}

function parseCheckedBadge(payload: unknown): CheckedBadge {
  if (payload === null) {
    return { tokenId: null, ownerAccount: null, status: null, metadataHashHex: null, badgeValid: null };
  }
  if (!isRecord(payload)) {
    throw new Error('check_badge payload is not an object');
  }
  const onChain = payload['on_chain'];
  if (!isRecord(onChain)) {
    throw new Error('check_badge payload has no on_chain object');
  }
  const badgeValid = payload['badge_valid'];
  if (badgeValid !== null && typeof badgeValid !== 'boolean' && badgeValid !== undefined) {
    throw new Error('check_badge badge_valid is not boolean');
  }
  return {
    tokenId: required(asDecimalId(payload['token_id']), 'check_badge token_id'),
    ownerAccount: required(asAccount(onChain['owner_account']), 'check_badge owner_account'),
    status: required(asStatus(onChain['status']), 'check_badge status'),
    metadataHashHex: required(asHash(onChain['metadata_hash_hex']), 'check_badge metadata_hash_hex'),
    badgeValid: (badgeValid as boolean | null | undefined) ?? null,
  };
}

function parseKeyOwner(payload: unknown): KeyOwner {
  if (payload === null) {
    return { ownerAccount: null, status: null };
  }
  if (!isRecord(payload)) {
    throw new Error('owner_of_key payload is not an object');
  }
  return {
    ownerAccount: required(asAccount(payload['owner']), 'owner_of_key owner'),
    status: required(asStatus(payload['status']), 'owner_of_key status'),
  };
}

function parseExtRefAgent(payload: unknown): ExtRefAgent {
  if (payload === null) {
    return { tokenId: null, ownerAccount: null, status: null, metadataHashHex: null };
  }
  if (!isRecord(payload)) {
    throw new Error('agent_by_external_reference payload is not an object');
  }
  return {
    tokenId: required(asDecimalId(payload['token_id']), 'agent_by_external_reference token_id'),
    ownerAccount: required(asAccount(payload['owner_account']), 'agent_by_external_reference owner_account'),
    status: required(asStatus(payload['status']), 'agent_by_external_reference status'),
    metadataHashHex: required(asHash(payload['metadata_hash_hex']), 'agent_by_external_reference metadata_hash_hex'),
  };
}

/** Parse a Retry-After header, defaulting to 1 s and capping at 5 s. Exported for tests. */
export function retryAfterSeconds(headers: Headers): number {
  const raw = headers.get('retry-after');
  if (raw === null) {
    return 1;
  }
  const seconds = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(seconds) || seconds < 0) {
    return 1;
  }
  return Math.min(seconds, MAX_RETRY_AFTER_S);
}

function failureResult<T>(kind: HostedFailureKind, detail: string): HostedCallResult<T> {
  return { status: 'failed', failure: { kind, detail }, readAt: new Date().toISOString() };
}

/** Sleep that resolves false early if the overall deadline fires. */
function sleepWithinBudget(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * One JSON-RPC tool call under a strict overall deadline, with a single
 * bounded 429 retry and strict envelope validation. Returns the inner
 * parsed payload (unknown shape — callers must strictly parse). Never
 * throws for hosted or transport problems. No path waits past the
 * deadline: fetch, the 429 wait, the retry, and the body read all share
 * one abort signal fired by a single timer.
 */
async function callToolRaw(
  toolName: string,
  args: Record<string, unknown>,
  options: McpCallOptions = {},
): Promise<{ ok: true; payload: unknown; readAt: string } | { ok: false; failure: HostedFailure }> {
  const fetchFn = options.fetchFn ?? fetch;
  const budgetMs = options.timeoutMs ?? CALL_TIMEOUT_MS;
  const deadline = Date.now() + budgetMs;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budgetMs);
  // Rejects when the deadline fires, so even a signal-ignoring fetch
  // cannot outlive the budget. (Real fetch also gets the signal, which
  // releases its socket promptly.)
  const deadlineSignal = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(new Error('deadline')), { once: true });
  });
  const timedOut = (): { ok: false; failure: HostedFailure } => ({
    ok: false,
    failure: { kind: 'timeout', detail: `hosted ${toolName} exceeded the ${budgetMs} ms overall budget` },
  });
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: `${toolName}-${Date.now()}`,
    method: 'tools/call',
    params: { name: toolName, arguments: args },
  });

  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let response: Response;
      try {
        response = await Promise.race([
          fetchFn(CONCORDIUM_MCP_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
            body,
            signal: controller.signal,
          }),
          deadlineSignal,
        ]);
      } catch (error) {
        const name = error instanceof Error ? error.name : '';
        const message = error instanceof Error ? error.message : String(error);
        if (controller.signal.aborted || message === 'deadline' || name === 'TimeoutError' || name === 'AbortError') {
          return timedOut();
        }
        return {
          ok: false,
          failure: { kind: 'transport', detail: `hosted ${toolName} unreachable: ${message.slice(0, 120)}` },
        };
      }

      if (response.status === 429 && attempt === 0) {
        // Retry only when the wait leaves time for another attempt.
        // Otherwise fail now; the deadline is never extended.
        const waitMs = retryAfterSeconds(response.headers) * 1000;
        if (waitMs >= deadline - Date.now()) {
          return {
            ok: false,
            failure: { kind: 'timeout', detail: `hosted ${toolName} 429 retry would exceed the overall budget` },
          };
        }
        const slept = await sleepWithinBudget(waitMs, controller.signal);
        if (!slept) {
          return timedOut();
        }
        continue;
      }
      if (response.status === 429) {
        return { ok: false, failure: { kind: 'rate_limited', detail: `hosted ${toolName} rate-limited after retry` } };
      }
      if (response.status < 200 || response.status >= 300) {
        return {
          ok: false,
          failure: { kind: 'transport', detail: `hosted ${toolName} returned HTTP ${response.status}` },
        };
      }

      let text: string;
      try {
        text = await Promise.race([
          response.text(),
          new Promise<never>((_, reject) => {
            if (controller.signal.aborted) {
              reject(new Error('deadline'));
              return;
            }
            controller.signal.addEventListener('abort', () => reject(new Error('deadline')), { once: true });
          }),
        ]);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (controller.signal.aborted || message === 'deadline') {
          return timedOut();
        }
        return {
          ok: false,
          failure: { kind: 'transport', detail: `hosted ${toolName} body unreadable: ${message.slice(0, 120)}` },
        };
      }
      if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
      return { ok: false, failure: { kind: 'oversized', detail: `hosted ${toolName} exceeded ${MAX_RESPONSE_BYTES} bytes` } };
      }

      let envelope: unknown;
      try {
        envelope = JSON.parse(text);
      } catch {
        return { ok: false, failure: { kind: 'malformed', detail: `hosted ${toolName} returned invalid JSON` } };
      }
      if (!isRecord(envelope)) {
        return { ok: false, failure: { kind: 'malformed', detail: `hosted ${toolName} envelope is not an object` } };
      }
      if (envelope['error'] !== undefined) {
        return { ok: false, failure: { kind: 'hosted_error', detail: `hosted ${toolName} reported an error` } };
      }
      const result = envelope['result'];
      if (!isRecord(result)) {
        return { ok: false, failure: { kind: 'malformed', detail: `hosted ${toolName} result is not an object` } };
      }
      if (result['isError'] === true) {
        return { ok: false, failure: { kind: 'hosted_error', detail: `hosted ${toolName} reported a tool error` } };
      }
      const content = result['content'];
      if (!Array.isArray(content) || content.length === 0 || !isRecord(content[0]) || content[0]['type'] !== 'text') {
        return { ok: false, failure: { kind: 'malformed', detail: `hosted ${toolName} has no text content` } };
      }
      const inner = content[0]['text'];
      if (typeof inner !== 'string') {
        return { ok: false, failure: { kind: 'malformed', detail: `hosted ${toolName} text content is not a string` } };
      }
      let payload: unknown;
      try {
        payload = JSON.parse(inner);
      } catch {
        return { ok: false, failure: { kind: 'malformed', detail: `hosted ${toolName} inner payload is not JSON` } };
      }
      return { ok: true, payload, readAt: new Date().toISOString() };
    }
    return { ok: false, failure: { kind: 'transport', detail: `hosted ${toolName} unreachable` } };
  } finally {
    clearTimeout(timer);
  }
}

async function readTool<T>(
  toolName: string,
  args: Record<string, unknown>,
  parse: (payload: unknown) => T,
  options: McpCallOptions = {},
): Promise<HostedCallResult<T>> {
  const raw = await callToolRaw(toolName, args, options);
  if (!raw.ok) {
    return { status: 'failed', failure: raw.failure, readAt: new Date().toISOString() };
  }
  try {
    return { status: 'ok', data: parse(raw.payload), readAt: raw.readAt };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failureResult('malformed', `hosted ${toolName}: ${message.slice(0, 120)}`);
  }
}

/** check_badge for one badge address. Badge shape is validated, never trusted. */
export async function readCheckBadge(
  badge: string,
  options: McpCallOptions = {},
): Promise<HostedCallResult<CheckedBadge>> {
  if (!/^[1-9A-HJ-NP-Za-km-z]{20,60}$/.test(badge)) {
    return { status: 'skipped', reason: 'no valid local badge address to check' };
  }
  return readTool('check_badge', { id: badge, network: CONCORDIUM_MCP_NETWORK }, parseCheckedBadge, options);
}

export interface Cis8KeyShape {
  readonly namespace: string;
  readonly keyType: string;
  /** Lowercase hex, 04-prefixed for uncompressed secp256k1. */
  readonly publicKeyHex: string;
}

/** owner_of_key for one external key. Null payload means no binding. */
export async function readOwnerOfKey(
  key: Cis8KeyShape,
  options: McpCallOptions = {},
): Promise<HostedCallResult<KeyOwner>> {
  return readTool(
    'owner_of_key',
    {
      network: CONCORDIUM_MCP_NETWORK,
      external_key: { namespace: key.namespace, key_type: key.keyType, public_key_hex: key.publicKeyHex },
    },
    parseKeyOwner,
    options,
  );
}

/** agent_by_external_reference for one CIS-8 key. Null payload means no agent. */
export async function readAgentByExtRef(
  contractIndex: number,
  contractSubindex: number,
  key: Cis8KeyShape,
  options: McpCallOptions = {},
): Promise<HostedCallResult<ExtRefAgent>> {
  return readTool(
    'agent_by_external_reference',
    {
      network: CONCORDIUM_MCP_NETWORK,
      external_reference: {
        contract_address: { index: contractIndex, subindex: contractSubindex },
        kind: 'Cis8',
        key: { namespace: key.namespace, key_type: key.keyType, public_key_hex: key.publicKeyHex },
      },
    },
    parseExtRefAgent,
    options,
  );
}
