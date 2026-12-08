import { defineChain } from "viem";
import "dotenv/config";

export const arcTestnet = defineChain({
  id: 5042002,
  name: "Arc Testnet",
  nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, // native/gas view — 18 decimals, distinct from the ERC-20 interface
  rpcUrls: {
    default: { http: [process.env.ARC_TESTNET_RPC_URL ?? "https://rpc.testnet.arc.io"] },
  },
  blockExplorers: {
    default: { name: "Arcscan", url: "https://testnet.arcscan.app" },
  },
  contracts: {
    // Canonical Multicall3 (verified deployed + functional on Arc Testnet).
    // Lets REST reads batch many eth_calls into one RPC request, which is
    // what keeps page loads under the RPC rate limit.
    multicall3: {
      address: "0xca11bde05977b3631167028862be2a173976ca11",
      blockCreated: 1,
    },
  },
});