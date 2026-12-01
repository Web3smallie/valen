/**
 * Fixture tests for check-verifier-dep. Everything runs in temp dirs with
 * stubbed pack/rebuild steps: the real node_modules tree is never touched.
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runCheck } from './check-verifier-dep.mjs';

const PKG = {
  name: 'valen-verifier',
  version: '1.0.0',
  main: 'dist/index.js',
  types: 'dist/index.d.ts',
  exports: {
    '.': { types: './dist/index.d.ts', default: './dist/index.js' },
    './package.json': './package.json',
  },
};

const DIST_FILES: Record<string, string> = {
  'dist/index.js': 'export const index = 1;\n',
  'dist/index.d.ts': 'export declare const index = 1;\n',
  'dist/borrower/verifyBorrower.js': 'export async function verifyBorrower() {}\n',
};

let worlds: string[] = [];
afterEach(() => {
  for (const world of worlds) {
    rmSync(world, { recursive: true, force: true });
  }
  worlds = [];
});

function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }
}

interface World {
  backendDir: string;
  verifierSourceDir: string;
  installedDir: string;
  packedDir: string;
  freshDir: string;
}

/** Copy-mode world: installed/ is an exact copy of the packed set. */
function setupCopyWorld(): World {
  const world = mkdtempSync(join(tmpdir(), 'check-dep-'));
  worlds.push(world);
  const backendDir = join(world, 'app');
  const verifierSourceDir = join(world, 'verifier');
  const installedDir = join(world, 'installed');
  const packedDir = join(world, 'packed');
  const freshDir = join(world, 'fresh');
  writeTree(backendDir, {
    'package.json': JSON.stringify({ dependencies: { 'valen-verifier': 'file:../verifier' } }),
  });
  writeTree(verifierSourceDir, {
    'package.json': JSON.stringify(PKG),
    ...DIST_FILES,
    'src/index.ts': '// source\n',
  });
  writeTree(packedDir, { 'package.json': JSON.stringify(PKG), ...DIST_FILES });
  // A rebuild emits at the destination root (like dist/ itself), not nested.
  const freshFiles: Record<string, string> = {};
  for (const [rel, content] of Object.entries(DIST_FILES)) {
    freshFiles[rel.replace(/^dist\//, '')] = content;
  }
  writeTree(freshDir, freshFiles);
  writeTree(installedDir, { 'package.json': JSON.stringify(PKG), ...DIST_FILES });
  return { backendDir, verifierSourceDir, installedDir, packedDir, freshDir };
}

function stubs(world: World) {
  return {
    pack: async (_src: string, work: string): Promise<string> => {
      const dest = join(work, 'package');
      mkdirSync(dest, { recursive: true });
      cpSync(world.packedDir, dest, { recursive: true });
      return dest;
    },
    rebuild: async (_src: string, dest: string): Promise<void> => {
      mkdirSync(dest, { recursive: true });
      cpSync(world.freshDir, dest, { recursive: true });
    },
  };
}

async function check(world: World, overrides: Partial<Parameters<typeof runCheck>[0]> = {}) {
  return runCheck({
    backendDir: world.backendDir,
    verifierSourceDir: world.verifierSourceDir,
    installedDir: world.installedDir,
    ...stubs(world),
    ...overrides,
  });
}

function setInstalledPkg(world: World, mutate: (pkg: Record<string, unknown>) => void): void {
  const path = join(world.installedDir, 'package.json');
  const pkg = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  mutate(pkg);
  writeFileSync(path, JSON.stringify(pkg));
}

describe('check-verifier-dep fixtures', () => {
  it('matching packages pass (copy mode)', async () => {
    const world = setupCopyWorld();
    const result = await check(world);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('stale compiled JavaScript fails the freshness gate', async () => {
    const world = setupCopyWorld();
    // Fresh rebuild emits new bytes; source dist/ was not rebuilt.
    writeFileSync(join(world.freshDir, 'index.js'), 'export const index = 2;\n');
    const result = await check(world);
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('stale');
  });

  it('missing declaration file in the installed copy fails', async () => {
    const world = setupCopyWorld();
    rmSync(join(world.installedDir, 'dist', 'index.d.ts'));
    const result = await check(world);
    expect(result.ok).toBe(false);
    expect(result.details.join('\n')).toContain('missing-from-installed');
  });

  it('extra file in the installed copy fails (copy mode)', async () => {
    const world = setupCopyWorld();
    writeFileSync(join(world.installedDir, 'dist', 'rogue.js'), '// not packed\n');
    const result = await check(world);
    expect(result.ok).toBe(false);
    expect(result.details.join('\n')).toContain('extra-in-installed');
  });

  it('missing file in the installed copy fails', async () => {
    const world = setupCopyWorld();
    rmSync(join(world.installedDir, 'dist', 'borrower', 'verifyBorrower.js'));
    const result = await check(world);
    expect(result.ok).toBe(false);
    expect(result.details.join('\n')).toContain('missing-from-installed');
  });

  it('changed exports in the installed copy fail the metadata gate', async () => {
    const world = setupCopyWorld();
    setInstalledPkg(world, (pkg) => {
      (pkg['exports'] as Record<string, unknown>)['./evil'] = './dist/rogue.js';
    });
    const result = await check(world);
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('"exports"');
  });

  it('stale installed copy (changed bytes) fails', async () => {
    const world = setupCopyWorld();
    writeFileSync(join(world.installedDir, 'dist', 'index.js'), 'export const index = 999;\n');
    const result = await check(world);
    expect(result.ok).toBe(false);
    expect(result.details.join('\n')).toContain('changed-in-installed');
  });

  it('version mismatch fails the metadata gate', async () => {
    const world = setupCopyWorld();
    setInstalledPkg(world, (pkg) => {
      pkg['version'] = '9.9.9';
    });
    const result = await check(world);
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('"version"');
  });

  it('symlink mode allows source-tree extras (src/, test/)', async () => {
    const world = setupCopyWorld();
    const linkDir = join(world.backendDir, '..', 'linkparent');
    mkdirSync(linkDir, { recursive: true });
    const link = join(linkDir, 'valen-verifier');
    symlinkSync(world.verifierSourceDir, link, 'dir');
    const result = await check(world, { installedDir: link });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('entry point missing from the packed set fails', async () => {
    const world = setupCopyWorld();
    rmSync(join(world.packedDir, 'dist', 'index.js'));
    const result = await check(world);
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('entry point "dist/index.js"');
  });

  it('missing backend file: declaration fails gate 0', async () => {
    const world = setupCopyWorld();
    writeFileSync(join(world.backendDir, 'package.json'), JSON.stringify({ dependencies: {} }));
    const result = await check(world);
    expect(result.ok).toBe(false);
    expect(result.errors.join('\n')).toContain('file:');
  });
});
