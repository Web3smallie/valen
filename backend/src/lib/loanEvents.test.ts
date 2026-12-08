/**
 * Offline tests for loan discovery. Dense [0, nextLoanId) enumeration
 * replaces the former full-range event scan (rejected by the RPC with
 * "requested range too large"). The RPC layer is mocked; no network.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { fetchAllLoanIds, MAX_LOAN_SCAN } from "./loanEvents.js";
import { readContract, getLogs } from "./rpc.js";

vi.mock("./rpc.js", () => ({
  readContract: vi.fn(),
  getLogs: vi.fn(),
}));

const mockedRead = readContract as unknown as ReturnType<typeof vi.fn>;
const mockedLogs = getLogs as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.resetAllMocks();
});

describe("fetchAllLoanIds", () => {
  it("enumerates [0, nextLoanId) with a single read and no event scan", async () => {
    mockedRead.mockResolvedValue(3n);
    expect(await fetchAllLoanIds()).toEqual([0n, 1n, 2n]);
    expect(mockedRead).toHaveBeenCalledTimes(1);
    expect(mockedLogs).not.toHaveBeenCalled();
  });

  it("returns [] when no loans exist", async () => {
    mockedRead.mockResolvedValue(0n);
    expect(await fetchAllLoanIds()).toEqual([]);
  });

  it("caps to the most recent MAX_LOAN_SCAN ids", async () => {
    mockedRead.mockResolvedValue(BigInt(MAX_LOAN_SCAN) + 500n);
    const ids = await fetchAllLoanIds();
    expect(ids).toHaveLength(MAX_LOAN_SCAN);
    expect(ids[0]).toBe(500n);
    expect(ids[ids.length - 1]).toBe(BigInt(MAX_LOAN_SCAN) + 499n);
  });
});
