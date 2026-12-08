/**
 * Offline test for the MCP chain module's DNS preference. The stdio
 * entry calls preferIpv4Dns() before any RPC read so WSL hosts with
 * broken IPv6 routes connect over IPv4 first (same host, same TLS).
 */
import { getDefaultResultOrder, setDefaultResultOrder } from 'node:dns';
import { describe, it, expect, afterEach } from 'vitest';
import { preferIpv4Dns } from './chain.js';

const previous = getDefaultResultOrder();

afterEach(() => {
  setDefaultResultOrder(previous);
});

describe('preferIpv4Dns', () => {
  it('configures IPv4-first DNS resolution process-wide', () => {
    setDefaultResultOrder('verbatim');
    preferIpv4Dns();
    expect(getDefaultResultOrder()).toBe('ipv4first');
  });
});
