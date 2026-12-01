/**
 * The MCP server's entire environment-variable surface. Only the
 * allowlisted endpoint variables below may be read; in particular the
 * server never reads anything matching key, secret, private, pass, or
 * mnemonic. A test proxies `process.env` to prove this.
 */

/** The only environment variables the MCP server may read. */
export const MCP_ENV_ALLOWLIST = ['ARC_TESTNET_RPC_URL'] as const;

export const DEFAULT_ARC_RPC_URL = 'https://rpc.testnet.arc.io';

export function getArcRpcUrl(): string {
  return process.env['ARC_TESTNET_RPC_URL'] ?? DEFAULT_ARC_RPC_URL;
}
