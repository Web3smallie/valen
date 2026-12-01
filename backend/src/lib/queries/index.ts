/**
 * Shared backend query layer: reusable contract reads and validation used
 * by both the REST routes and (from Phase 4) the MCP tools.
 */
export * from './types.js';
export * from './credit.js';
export * from './loans.js';
export * from './pool.js';
export * from './prepareLoan.js';
export * from './borrowerTrust.js';
export * from './concordiumCrossCheck.js';
export * from './loanScan.js';
