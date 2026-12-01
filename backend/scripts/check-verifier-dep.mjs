#!/usr/bin/env node
/**
 * check-verifier-dep: fail-closed integrity gate between the verifier
 * source tree and the backend's installed `valen-verifier` dependency.
 *
 * Four gates; any failure exits 1 with a precise cause:
 *  0. backend package.json declares `valen-verifier` as a file: dependency
 *     resolving to the expected verifier source directory.
 *  1. Metadata: installed package.json name/version/exports/main/types are
 *     deep-equal to the source package.json.
 *  2. Freshness: the verifier's pinned tsc rebuilds dist/ into a temp dir
 *     and the fresh emit is byte-identical (same file set, same bytes) to
 *     the source dist/. tsc emit is deterministic for fixed inputs, so any
 *     difference means dist/ is stale or hand-edited. (This is the live
 *     risk under npm's file: symlink semantics, where the installed copy
 *     can never go stale but dist/ can.)
 *  3. Packaging: `npm pack` the source, extract, and byte-compare every
 *     packed file against the installed copy. Missing or changed files
 *     always fail. Extra installed files fail in copy mode; in symlink
 *     mode (installed dir realpath == source dir) extras are expected
 *     (src/, test/) and pass.
 *  4. Entry points: every file referenced by package.json exports/main/
 *     types exists in the packed set.
 *
 * Comparison is over extracted contents (never tarball bytes: gzip output
 * is not deterministic). The report prints a deterministic package-content
 * hash: sha256 over sorted (path + NUL + bytes) of the packed set.
 *
 * Pure node, zero dependencies. Importable for fixture tests; the CLI
 * wrapper at the bottom supplies default paths and real pack/rebuild.
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SHOW_DIFF_LIMIT = 20;

/** Sorted relative (posix-style) file paths under dir, recursive. */
export function listFiles(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        out.push(relative(dir, full).split(sep).join('/'));
      }
    }
  };
  walk(dir);
  out.sort();
  return out;
}

/** Deterministic content hash over a sorted file set: sha256(path + NUL + bytes). */
export function packageContentHash(dir, files) {
  const hash = createHash('sha256');
  const sorted = [...files].sort();
  for (const rel of sorted) {
    hash.update(rel, 'utf8');
    hash.update(Buffer.from([0]));
    hash.update(readFileSync(join(dir, rel)));
  }
  return `0x${hash.digest('hex')}`;
}

/**
 * Byte-compare two trees. Returns { missing, extra, changed } as sorted
 * relative-path lists (missing/changed are relative to expectedDir).
 */
export function compareTrees(expectedDir, actualDir) {
  const expected = listFiles(expectedDir);
  const actual = new Set(listFiles(actualDir));
  const missing = [];
  const changed = [];
  for (const rel of expected) {
    if (!actual.has(rel)) {
      missing.push(rel);
      continue;
    }
    const a = readFileSync(join(expectedDir, rel));
    const b = readFileSync(join(actualDir, rel));
    if (!a.equals(b)) {
      changed.push(rel);
    }
  }
  const expectedSet = new Set(expected);
  const extra = [...actual].filter((rel) => !expectedSet.has(rel)).sort();
  return { missing, extra, changed };
}

function stableJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableJson(entry)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}

/** Deep-equal on the packaging-relevant metadata keys. Returns error strings. */
export function checkMetadata(sourcePkg, installedPkg) {
  const errors = [];
  for (const key of ['name', 'version', 'main', 'types', 'exports']) {
    if (stableJson(sourcePkg[key]) !== stableJson(installedPkg[key])) {
      errors.push(
        `package.json "${key}" differs: source=${stableJson(sourcePkg[key])} installed=${stableJson(installedPkg[key])}`,
      );
    }
  }
  return errors;
}

function exportTargets(pkg) {
  const targets = [];
  if (typeof pkg.main === 'string') {
    targets.push(pkg.main);
  }
  if (typeof pkg.types === 'string') {
    targets.push(pkg.types);
  }
  const walk = (node) => {
    if (typeof node === 'string') {
      targets.push(node);
    } else if (node !== null && typeof node === 'object') {
      for (const value of Object.values(node)) {
        walk(value);
      }
    }
  };
  walk(pkg.exports);
  return [...new Set(targets.map((target) => target.replace(/^\.\//, '')))];
}

/** Every exports/main/types target must exist in the packed set. */
export function checkEntryPoints(pkg, packedFiles) {
  const packed = new Set(packedFiles);
  return exportTargets(pkg)
    .filter((target) => !packed.has(target))
    .map((target) => `entry point "${target}" is referenced by package.json but missing from the packed package`);
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** Default pack: `npm pack` the source dir, extract, return the package/ dir. */
export async function packWithNpm(sourceDir, destDir) {
  const cacheDir = join(destDir, 'npm-cache');
  const { stdout } = await execFileAsync(
    'npm',
    ['pack', '--json', '--pack-destination', destDir, '--loglevel', 'error'],
    { cwd: sourceDir, env: { ...process.env, npm_config_cache: cacheDir }, maxBuffer: 16 * 1024 * 1024 },
  );
  let entries;
  try {
    entries = JSON.parse(stdout);
  } catch {
    throw new Error(`npm pack produced unparsable output: ${stdout.slice(0, 300)}`);
  }
  const filename = entries?.[0]?.filename;
  if (typeof filename !== 'string') {
    throw new Error(`npm pack produced no tarball entry: ${stdout.slice(0, 300)}`);
  }
  // npm tarballs prefix every member with `package/`, so extraction
  // lands directly in destDir/package/.
  await execFileAsync('tar', ['-xzf', join(destDir, filename), '-C', destDir]);
  const top = join(destDir, 'package');
  if (!existsSync(join(top, 'package.json'))) {
    throw new Error(`packed tarball has no package/package.json (tarball: ${filename})`);
  }
  return top;
}

/** Default rebuild: verifier's pinned tsc emits into destDir. */
export async function rebuildWithTsc(sourceDir, destDir) {
  const tsc = join(sourceDir, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
  if (!existsSync(tsc)) {
    throw new Error(
      `verifier TypeScript compiler not found at ${tsc}. Run "npm install" in ${sourceDir} first.`,
    );
  }
  await execFileAsync(tsc, ['-p', join(sourceDir, 'tsconfig.build.json'), '--outDir', destDir], {
    cwd: sourceDir,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function formatDiff(label, rels) {
  if (rels.length === 0) {
    return [];
  }
  const shown = rels.slice(0, SHOW_DIFF_LIMIT);
  const tail = rels.length > shown.length ? ` (+${rels.length - shown.length} more)` : '';
  return [`${label} (${rels.length}): ${shown.join(', ')}${tail}`];
}

/**
 * Run all gates. pack/rebuild are injectable for fixture tests:
 *   pack(sourceDir, workSubdir) -> packedDir
 *   rebuild(sourceDir, destDir) -> void (emits fresh dist into destDir)
 * Returns { ok, errors, details } and never throws for check failures
 * (only for programmer errors such as missing fixture dirs).
 */
export async function runCheck({ backendDir, verifierSourceDir, installedDir, workDir, pack, rebuild }) {
  const errors = [];
  const details = [];
  const doPack = pack ?? packWithNpm;
  const doRebuild = rebuild ?? rebuildWithTsc;

  // Gate 0: backend declares the file: dependency.
  const backendPkgPath = join(backendDir, 'package.json');
  if (!existsSync(backendPkgPath)) {
    return { ok: false, errors: [`backend package.json not found at ${backendPkgPath}`], details };
  }
  const backendPkg = readJson(backendPkgPath);
  const depSpec = backendPkg?.dependencies?.['valen-verifier'];
  if (typeof depSpec !== 'string' || !depSpec.startsWith('file:')) {
    errors.push(
      `backend package.json must declare "valen-verifier": "file:../verifier" (found: ${JSON.stringify(depSpec)})`,
    );
  } else {
    const resolved = join(backendDir, depSpec.slice('file:'.length));
    try {
      if (realpathSync(resolved) !== realpathSync(verifierSourceDir)) {
        errors.push(`backend file: dependency resolves to ${resolved}, expected ${verifierSourceDir}`);
      }
    } catch {
      errors.push(`backend file: dependency target ${resolved} does not exist`);
    }
  }

  // Installed + source must both exist before any comparison.
  if (!existsSync(join(installedDir, 'package.json'))) {
    errors.push(`installed valen-verifier not found at ${installedDir}. Run "npm install" in ${backendDir}.`);
  }
  if (!existsSync(join(verifierSourceDir, 'package.json'))) {
    errors.push(`verifier source not found at ${verifierSourceDir}.`);
  }
  if (errors.length > 0) {
    return { ok: false, errors, details };
  }

  // Gate 1: metadata identity.
  const sourcePkg = readJson(join(verifierSourceDir, 'package.json'));
  const installedPkg = readJson(join(installedDir, 'package.json'));
  errors.push(...checkMetadata(sourcePkg, installedPkg));

  const work = workDir ?? mkdtempSync(join(dirname(fileURLToPath(import.meta.url)), '.check-'));
  let freshDir = null;
  let packedDir = null;
  try {
    // Gate 2: dist freshness vs a fresh pinned-tsc rebuild.
    const sourceDist = join(verifierSourceDir, 'dist');
    if (!existsSync(sourceDist)) {
      errors.push(`verifier dist/ missing at ${sourceDist}. Run "npm run build" in ${verifierSourceDir}.`);
    } else {
      freshDir = join(work, 'fresh-dist');
      try {
        await doRebuild(verifierSourceDir, freshDir);
      } catch (error) {
        errors.push(`verifier rebuild failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (freshDir !== null && existsSync(freshDir)) {
        const diff = compareTrees(freshDir, sourceDist);
        if (diff.missing.length > 0 || diff.changed.length > 0) {
          errors.push(
            `verifier dist/ is stale (differs from a fresh pinned-tsc rebuild). Run "npm run build" in ${verifierSourceDir}.`,
          );
          details.push(...formatDiff('missing-from-dist', diff.missing));
          details.push(...formatDiff('changed-in-dist', diff.changed));
        }
        if (diff.extra.length > 0) {
          errors.push('verifier dist/ contains emitted files the fresh rebuild does not produce (stale artifacts).');
          details.push(...formatDiff('extra-in-dist', diff.extra));
        }
      }
    }

    // Gate 3 + 4: pack and compare against installed.
    const packWork = join(work, 'pack');
    try {
      packedDir = await doPack(verifierSourceDir, packWork);
    } catch (error) {
      errors.push(`npm pack of ${verifierSourceDir} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (packedDir !== null && existsSync(packedDir)) {
      const packedFiles = listFiles(packedDir);
      details.push(`packed files: ${packedFiles.length}`);
      details.push(`package content hash: ${packageContentHash(packedDir, packedFiles)}`);
      errors.push(...checkEntryPoints(sourcePkg, packedFiles));
      const installedDiff = compareTrees(packedDir, installedDir);
      if (installedDiff.missing.length > 0 || installedDiff.changed.length > 0) {
        errors.push('installed valen-verifier differs from the packed verifier package. Refresh the backend dependency.');
        details.push(...formatDiff('missing-from-installed', installedDiff.missing));
        details.push(...formatDiff('changed-in-installed', installedDiff.changed));
      }
      let symlinkMode = false;
      try {
        symlinkMode = realpathSync(installedDir) === realpathSync(verifierSourceDir);
      } catch {
        symlinkMode = false;
      }
      details.push(`installed mode: ${symlinkMode ? 'symlink (extras allowed: src/, test/, …)' : 'copy (exact set required)'}`);
      if (!symlinkMode && installedDiff.extra.length > 0) {
        errors.push('installed valen-verifier contains files absent from the packed package.');
        details.push(...formatDiff('extra-in-installed', installedDiff.extra));
      }
    }
  } finally {
    if (workDir === undefined) {
      rmSync(work, { recursive: true, force: true });
    }
  }
  return { ok: errors.length === 0, errors, details };
}

function defaultPaths() {
  const scriptsDir = dirname(fileURLToPath(import.meta.url));
  const backendDir = dirname(scriptsDir);
  const verifierSourceDir = join(backendDir, '..', 'verifier');
  return {
    backendDir,
    verifierSourceDir,
    installedDir: join(backendDir, 'node_modules', 'valen-verifier'),
  };
}

const invokedAsCli = process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedAsCli) {
  const runId = randomUUID().slice(0, 8);
  const workDir = mkdtempSync(join(dirname(fileURLToPath(import.meta.url)), `.check-${runId}-`));
  try {
    const result = await runCheck({ ...defaultPaths(), workDir });
    for (const line of result.details) {
      console.log(`  ${line}`);
    }
    if (result.ok) {
      console.log('check-verifier-dep: PASS — installed valen-verifier matches the packed verifier package');
    } else {
      console.log('check-verifier-dep: FAIL');
      for (const error of result.errors) {
        console.log(`  ERROR: ${error}`);
      }
      process.exitCode = 1;
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
