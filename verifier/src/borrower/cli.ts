#!/usr/bin/env node
/**
 * CLI: verify one borrower wallet + public key against live testnet state.
 *
 *   npm run verify:borrower -- --wallet 0x... --key 04... [--json]
 *
 * Prints the verdict with evidence (or JSON with --json). Exit code is 0
 * if and only if verifiedBorrower is true; usage errors exit 2.
 * Read-only: contract invokes and HTTPS fetches, never transactions.
 */
import { LiveArcReads } from '../arc/contracts.js';
import { LiveConcordiumNode } from '../concordium/node.js';
import { aggregate, printReport } from '../report.js';
import { verifyBorrower } from './verifyBorrower.js';

function usage(): string {
  return [
    'Usage: verify:borrower -- --wallet 0x... --key <hex> [--json]',
    '',
    '  --wallet  borrower Arc wallet (0x + 40 hex; mixed-case must carry EIP-55)',
    '  --key     borrower secp256k1 key: 04-prefixed (130 hex) or bare X||Y (128 hex)',
    '  --json    print the verdict as JSON instead of human-readable evidence',
  ].join('\n');
}

function parseArgs(argv: string[]): { wallet: string; key: string; json: boolean } | 'help' | null {
  let wallet: string | null = null;
  let key: string | null = null;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === '--wallet') {
      wallet = argv[(i += 1)] ?? null;
    } else if (arg === '--key') {
      key = argv[(i += 1)] ?? null;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--help' || arg === '-h') {
      return 'help';
    } else {
      return null;
    }
  }
  if (wallet === null || key === null) {
    return null;
  }
  return { wallet, key, json };
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed === 'help') {
    console.log(usage());
    process.exitCode = 0;
    return;
  }
  if (parsed === null) {
    console.error(usage());
    process.exitCode = 2;
    return;
  }
  let verdict;
  try {
    verdict = await verifyBorrower(
      { concordium: new LiveConcordiumNode(), arc: new LiveArcReads() },
      { wallet: parsed.wallet, publicKey: parsed.key },
    );
  } catch (error) {
    console.error(`run failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    process.exitCode = 1;
    return;
  }
  if (parsed.json) {
    console.log(JSON.stringify(verdict, null, 2));
  } else {
    const evidence = aggregate([...verdict.identity.checks, ...verdict.valenAgent.checks]);
    console.log(`verifiedBorrower: ${String(verdict.verifiedBorrower)}`);
    console.log(`identity: ${verdict.identity.verdict} | valenAgent: ${verdict.valenAgent.verdict}`);
    console.log(`operator: ${verdict.operatorAccount ?? 'unknown'} | token: ${verdict.tokenId ?? 'unknown'}`);
    console.log(`agentId: ${verdict.valenAgent.agentId ?? 'unregistered'}`);
    console.log(
      `recipientApproval: ${verdict.recipientApproval.approved === null ? 'unknown' : String(verdict.recipientApproval.approved)} (informational)`,
    );
    console.log(`concordium: ${verdict.concordiumBlock ?? 'unknown'} | arc: ${verdict.arcBlock ?? 'unknown'}`);
    console.log('');
    console.log(printReport(evidence));
    for (const check of verdict.recipientApproval.checks) {
      console.log(`## ${check.name} (informational, excluded from verdict)`);
      for (const row of check.rows) {
        console.log(`  [${row.verdict}] ${row.source} @ ${row.block}`);
        console.log(`    endpoint: ${row.endpoint}`);
        console.log(`    raw:      ${row.raw}`);
        console.log(`    derived:  ${row.derived}`);
      }
      console.log('');
    }
    if (verdict.recipientApproval.label !== null) {
      console.log(`label (untrusted): ${verdict.recipientApproval.label.value}`);
    }
    console.log('limits:');
    for (const limit of verdict.limits) {
      console.log(`  - ${limit}`);
    }
  }
  process.exitCode = verdict.verifiedBorrower ? 0 : 1;
}

await main();
