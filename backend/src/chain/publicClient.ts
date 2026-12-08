import { createPublicClient, http } from "viem";
import { arcTestnet } from "../config/arc.js";

export const publicClient = createPublicClient({
  chain: arcTestnet,
  transport: http(process.env.ARC_TESTNET_RPC_URL, {
    // Blip-tolerant but gentle: 3 attempts max, 750ms spacing (up from the
    // 100ms default) so a struggling endpoint gets room to recover.
    // Deliberately the ONLY retry layer: wrapper-level retries would stack
    // multiplicatively (9+ physical calls per logical read during an
    // outage). Sustained 429s therefore fail fast to a clear 502, and the
    // MCP scan keeps its own documented per-chunk backoff.
    // (The MCP server owns a separate client; this covers REST, listeners,
    // and agent reads only.)
    retryCount: 2,
    retryDelay: 750,
  }),
});