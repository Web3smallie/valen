/**
 * Finalized Arc reads for the MCP server. This module owns a dedicated
 * viem client (it must not touch the REST singleton's configuration)
 * and every read pins the `finalized` block tag.
 */
import { setDefaultResultOrder } from 'node:dns';
import { createPublicClient, http, type Address, type Hex } from 'viem';
import { getArcRpcUrl } from './env.js';

/**
 * Resolve IPv4 (A) answers before IPv6 (AAAA) for every lookup in this
 * process. WSL hosts routinely advertise IPv6 nameservers/routes that
 * cannot actually reach the public internet; with Node's default
 * `verbatim` order the client attempts unreachable IPv6 first and the
 * whole request can stall into `ETIMEDOUT` even though IPv4 works.
 * Same host, same TLS verification — only the answer order changes.
 * The stdio entry calls this before any RPC read runs.
 */
export function preferIpv4Dns(): void {
  setDefaultResultOrder('ipv4first');
}

export const ERC1967_IMPL_SLOT =
  '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc' as const;

export interface ArcFinalityReader {
  getChainId(): Promise<number>;
  getFinalizedBlockNumber(): Promise<bigint>;
  getStorageAtFinalized(address: Address, slot: Hex): Promise<Hex | undefined>;
  getBytecodeAtFinalized(address: Address): Promise<Hex | undefined>;
}

export function liveArcFinalityReader(rpcUrl: string = getArcRpcUrl()): ArcFinalityReader {
  const client = createPublicClient({ transport: http(rpcUrl) });
  return {
    getChainId: () => client.getChainId(),
    getFinalizedBlockNumber: async () => (await client.getBlock({ blockTag: 'finalized' })).number,
    getStorageAtFinalized: (address, slot) => client.getStorageAt({ address, slot, blockTag: 'finalized' }),
    getBytecodeAtFinalized: (address) => client.getBytecode({ address, blockTag: 'finalized' }),
  };
}
