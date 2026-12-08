/**
 * VALEN_DISABLE_LISTENERS parsing: hosted API servers skip the console
 * event watchers (pure baseline RPC load); local development keeps the
 * current always-on behavior unless explicitly disabled. Pure predicate
 * tests — the watchers themselves are never started here.
 */
import { describe, expect, it } from "vitest";
import { isListenersEnabled } from "./loanEvents.js";

describe("isListenersEnabled", () => {
  it("keeps listeners on by default", () => {
    expect(isListenersEnabled({})).toBe(true);
    expect(isListenersEnabled({ VALEN_DISABLE_LISTENERS: "" })).toBe(true);
    expect(isListenersEnabled({ VALEN_DISABLE_LISTENERS: "0" })).toBe(true);
    expect(isListenersEnabled({ VALEN_DISABLE_LISTENERS: "false" })).toBe(true);
    expect(isListenersEnabled({ VALEN_DISABLE_LISTENERS: "no" })).toBe(true);
  });

  it("disables listeners on 1 or true, case-insensitively", () => {
    expect(isListenersEnabled({ VALEN_DISABLE_LISTENERS: "1" })).toBe(false);
    expect(isListenersEnabled({ VALEN_DISABLE_LISTENERS: "true" })).toBe(false);
    expect(isListenersEnabled({ VALEN_DISABLE_LISTENERS: "TRUE" })).toBe(false);
    expect(isListenersEnabled({ VALEN_DISABLE_LISTENERS: " True " })).toBe(false);
  });
});
