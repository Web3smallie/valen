import { publicClient } from "../chain/publicClient.js";
import { contracts } from "../config/contracts.js";
import { LoanRegistryAbi } from "../abis/LoanRegistry.js";
import { RevenueRouterAbi } from "../abis/RevenueRouter.js";

/**
 * Event-listener poll cadence. These watchers only log to the console,
 * so they poll slowly: ten watchers at viem's default sub-4s cadence
 * would burn the RPC rate limit as pure baseline load even with zero
 * user traffic. Thirty seconds keeps logs fresh without crowding out
 * real reads.
 */
export const LISTENER_POLL_MS = 30000;

/**
 * VALEN_DISABLE_LISTENERS=1 (or "true") skips the console event
 * watchers: on a hosted API they are pure baseline RPC load. Absent,
 * empty, or any other value keeps them on (local development
 * behavior is unchanged).
 */
export function isListenersEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env["VALEN_DISABLE_LISTENERS"];
  if (raw === undefined) return true;
  const normalized = raw.trim().toLowerCase();
  return normalized !== "1" && normalized !== "true";
}

export function startLoanEventListeners() {
  const unwatchRequested = publicClient.watchContractEvent({
    address: contracts.loanRegistry,
    abi: LoanRegistryAbi,
    eventName: "LoanRequested",
    pollingInterval: LISTENER_POLL_MS,
    onLogs: (logs) => {
      for (const log of logs) {
        console.log("[LoanRequested]", log.args);
      }
    },
  });

  const unwatchApproved = publicClient.watchContractEvent({
    address: contracts.loanRegistry,
    abi: LoanRegistryAbi,
    eventName: "LoanApproved",
    pollingInterval: LISTENER_POLL_MS,
    onLogs: (logs) => {
      for (const log of logs) {
        console.log("[LoanApproved]", log.args);
      }
    },
  });

  const unwatchFunded = publicClient.watchContractEvent({
    address: contracts.loanRegistry,
    abi: LoanRegistryAbi,
    eventName: "LoanFunded",
    pollingInterval: LISTENER_POLL_MS,
    onLogs: (logs) => {
      for (const log of logs) {
        console.log("[LoanFunded]", log.args);
      }
    },
  });

  const unwatchMilestone = publicClient.watchContractEvent({
    address: contracts.loanRegistry,
    abi: LoanRegistryAbi,
    eventName: "MilestoneReleased",
    pollingInterval: LISTENER_POLL_MS,
    onLogs: (logs) => {
      for (const log of logs) {
        console.log("[MilestoneReleased]", log.args);
      }
    },
  });

  const unwatchStatus = publicClient.watchContractEvent({
    address: contracts.loanRegistry,
    abi: LoanRegistryAbi,
    eventName: "LoanStatusChanged",
    pollingInterval: LISTENER_POLL_MS,
    onLogs: (logs) => {
      for (const log of logs) {
        console.log("[LoanStatusChanged]", log.args);
      }
    },
  });

  const unwatchDefaulted = publicClient.watchContractEvent({
    address: contracts.loanRegistry,
    abi: LoanRegistryAbi,
    eventName: "LoanDefaulted",
    pollingInterval: LISTENER_POLL_MS,
    onLogs: (logs) => {
      for (const log of logs) {
        console.log("[LoanDefaulted]", log.args);
      }
    },
  });

  const unwatchRevenue = publicClient.watchContractEvent({
    address: contracts.revenueRouter,
    abi: RevenueRouterAbi,
    eventName: "RevenueReceived",
    pollingInterval: LISTENER_POLL_MS,
    onLogs: (logs) => {
      for (const log of logs) {
        console.log("[RevenueReceived]", log.args);
      }
    },
  });

  const unwatchSelfRepay = publicClient.watchContractEvent({
    address: contracts.revenueRouter,
    abi: RevenueRouterAbi,
    eventName: "SelfRepayment",
    pollingInterval: LISTENER_POLL_MS,
    onLogs: (logs) => {
      for (const log of logs) {
        console.log("[SelfRepayment]", log.args);
      }
    },
  });

  const unwatchRecovered = publicClient.watchContractEvent({
    address: contracts.revenueRouter,
    abi: RevenueRouterAbi,
    eventName: "RepaymentRecovered",
    pollingInterval: LISTENER_POLL_MS,
    onLogs: (logs) => {
      for (const log of logs) {
        console.log("[RepaymentRecovered]", log.args);
      }
    },
  });

  const unwatchFullyRepaid = publicClient.watchContractEvent({
    address: contracts.revenueRouter,
    abi: RevenueRouterAbi,
    eventName: "LoanFullyRepaid",
    pollingInterval: LISTENER_POLL_MS,
    onLogs: (logs) => {
      for (const log of logs) {
        console.log("[LoanFullyRepaid]", log.args);
      }
    },
  });

  console.log("Loan event listeners started.");

  return () => {
    unwatchRequested();
    unwatchApproved();
    unwatchFunded();
    unwatchMilestone();
    unwatchStatus();
    unwatchDefaulted();
    unwatchRevenue();
    unwatchSelfRepay();
    unwatchRecovered();
    unwatchFullyRepaid();
  };
}
