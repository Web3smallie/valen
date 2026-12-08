/**
 * The MCP server's entire environment-variable surface. Only the
 * allowlisted variables below may be read; in particular the server
 * never reads anything matching key, secret, private, pass, or
 * mnemonic. A test proxies `process.env` to prove this, and a source
 * scan confines every `process.env` access to this file.
 *
 * The HTTP transport adds three endpoint variables (port, bearer
 * credential, public hostname). VALEN_MCP_AUTH_TOKEN is inbound-auth
 * key material by necessity: the server holds it only to compare
 * against presented credentials, never logs or returns it.
 */

/** The only environment variables the MCP server may read. */
export const MCP_ENV_ALLOWLIST = [
  'ARC_TESTNET_RPC_URL',
  'PORT',
  'VALEN_MCP_AUTH_TOKEN',
  'RENDER_EXTERNAL_HOSTNAME',
  'VALEN_MCP_ALLOWED_HOSTS',
] as const;

export const DEFAULT_ARC_RPC_URL = 'https://rpc.testnet.arc.io';

/** Default HTTP port when PORT is unset (Render always injects PORT). */
export const DEFAULT_HTTP_PORT = 3000;

export function getArcRpcUrl(): string {
  return process.env['ARC_TESTNET_RPC_URL'] ?? DEFAULT_ARC_RPC_URL;
}

/** HTTP listen port. Throws on present-but-invalid values (fail closed). */
export function getHttpPort(): number {
  const raw = process.env['PORT'];
  if (raw === undefined || raw === '') return DEFAULT_HTTP_PORT;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`PORT is not a number: ${raw.slice(0, 20)}`);
  }
  const port = Number.parseInt(raw, 10);
  if (port < 1 || port > 65535) {
    throw new Error(`PORT out of range: ${raw.slice(0, 20)}`);
  }
  return port;
}

/** Expected bearer credential. Missing or blank refuses to start. */
export function getMcpAuthToken(): string {
  const token = process.env['VALEN_MCP_AUTH_TOKEN'];
  if (token === undefined || token.trim() === '') {
    throw new Error('VALEN_MCP_AUTH_TOKEN is not set: refusing to serve unauthenticated MCP');
  }
  return token;
}

/**
 * Hostnames accepted on Host/Origin headers: Render's injected public
 * hostname plus any operator-configured extras (comma-separated).
 * Loopback is always accepted separately for local operation.
 */
export function getConfiguredHosts(): readonly string[] {
  const hosts: string[] = [];
  const renderHost = process.env['RENDER_EXTERNAL_HOSTNAME'];
  if (renderHost !== undefined && renderHost.trim() !== '') {
    hosts.push(renderHost.trim().toLowerCase());
  }
  const extra = process.env['VALEN_MCP_ALLOWED_HOSTS'];
  if (extra !== undefined && extra.trim() !== '') {
    for (const entry of extra.split(',')) {
      const host = entry.trim().toLowerCase();
      if (host !== '') hosts.push(host);
    }
  }
  return hosts;
}
