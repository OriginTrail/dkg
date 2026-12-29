// Drift-guard for the single-source suite manifest (devnet/suites.json). Pure
// filesystem/JSON — needs NO live devnet — so it runs fast in CI and locally,
// catching the classic failure mode where a new suite is added under devnet/ but
// forgotten in the sweep list / pnpm-workspace / package.json (otReviewAgent #1397).
import { describe, it, expect } from 'vitest';
import { once } from 'node:events';
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { relative, resolve } from 'node:path';
import { json } from 'node:stream/consumers';
import { isDevnetScript, isHarness, placementProblems, startablePrograms, uncheckedTsconfigs, type SuitePlaces } from '../../scripts/lib/qa/suite-places.mjs';
import { devnetProvider } from './gas-margin-provider.js';

const DEVNET = resolve(import.meta.dirname, '..');
const ROOT = resolve(DEVNET, '..');
const manifest = JSON.parse(readFileSync(resolve(DEVNET, 'suites.json'), 'utf8')) as {
  prCoverage: string[];
  all: string[];
} & SuitePlaces;

// Suite dirs actually present on disk: devnet/<x>/ with a vitest.config.ts, minus
// the underscore-prefixed infra dirs (_bootstrap).
const onDisk = readdirSync(DEVNET, { withFileTypes: true })
  .filter((e) => e.isDirectory() && !e.name.startsWith('_'))
  .map((e) => e.name)
  .filter((n) => existsSync(resolve(DEVNET, n, 'vitest.config.ts')))
  .sort();

describe('devnet suite manifest (suites.json) — drift guard', () => {
  it('prCoverage ⊆ all', () => {
    const missing = manifest.prCoverage.filter((s) => !manifest.all.includes(s));
    expect(missing, `prCoverage entries not in all: ${missing.join(', ')}`).toEqual([]);
  });

  it('all == on-disk suites (no untracked or stale entries)', () => {
    const sorted = [...manifest.all].sort();
    const untracked = onDisk.filter((s) => !manifest.all.includes(s));
    const stale = manifest.all.filter((s) => !onDisk.includes(s));
    expect(untracked, `suites on disk but MISSING from suites.json: ${untracked.join(', ')}`).toEqual([]);
    expect(stale, `suites in suites.json with NO dir on disk: ${stale.join(', ')}`).toEqual([]);
    expect(sorted).toEqual(onDisk);
  });

  it('every suite in all has a vitest.config.ts', () => {
    for (const s of manifest.all) {
      expect(existsSync(resolve(DEVNET, s, 'vitest.config.ts')), `missing ${s}/vitest.config.ts`).toBe(true);
    }
  });

  it('every suite in all is a pnpm-workspace package', () => {
    const ws = readFileSync(resolve(ROOT, 'pnpm-workspace.yaml'), 'utf8');
    // entries look like:  - "devnet/<suite>"
    const listed = new Set(
      [...ws.matchAll(/["']?devnet\/([^"'\s]+)["']?/g)].map((m) => m[1]),
    );
    const missing = manifest.all.filter((s) => !listed.has(s));
    expect(missing, `suites not in pnpm-workspace.yaml: ${missing.join(', ')}`).toEqual([]);
  });

  it('every suite in all has a package.json test:devnet:* script pointing at its config', () => {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    // Collect the dirs referenced by every `--config devnet/<dir>/vitest.config.ts`
    // (script NAME may not match dir, e.g. v10-e2e → v10-end-to-end — so match the PATH).
    const scripted = new Set<string>();
    for (const cmd of Object.values(pkg.scripts ?? {})) {
      const m = /--config\s+devnet\/([^/]+)\/vitest\.config\.ts/.exec(cmd);
      if (m) scripted.add(m[1]);
    }
    const missing = manifest.all.filter((s) => !scripted.has(s));
    expect(missing, `suites with no test:devnet:* script: ${missing.join(', ')}`).toEqual([]);
  });

  it('is internally sound: all dirs exist and are directories', () => {
    for (const s of manifest.all) {
      const p = resolve(DEVNET, s);
      expect(existsSync(p) && statSync(p).isDirectory(), `${s} is not a directory`).toBe(true);
    }
  });

  // A suite that nothing starts goes out of date without anybody noticing.
  it('every suite, devnet script, recovery harness and program under devnet/ has a place where it runs, or a reason why not', () => {
    const scriptsDir = resolve(ROOT, 'scripts');
    const scripts = readdirSync(scriptsDir).filter(isDevnetScript);
    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    const harnesses = Object.keys(pkg.scripts).filter(isHarness);
    const folders = readdirSync(DEVNET, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    const programs = startablePrograms({
      files: folders.flatMap((folder) => readdirSync(resolve(DEVNET, folder)).map((file) => `devnet/${folder}/${file}`)),
      read: (file) => readFileSync(resolve(ROOT, file), 'utf8'),
      guidesOf: (folder) => readdirSync(resolve(DEVNET, folder)).filter((file) => file.endsWith('.md'))
        .map((file) => readFileSync(resolve(DEVNET, folder, file), 'utf8')).join('\n'),
      rootScripts: pkg.scripts,
    });
    // Nothing found would mean that nobody looked.
    expect(scripts.length).toBeGreaterThan(30);
    expect(harnesses.length).toBeGreaterThan(5);
    expect(programs.length).toBeGreaterThan(2);
    const read = (file: string) => {
      const path = resolve(scriptsDir, file);
      return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
    };
    const readSuite = (id: string) => readdirSync(resolve(DEVNET, id)).filter((file) => file.endsWith('.ts'))
      .map((file) => readFileSync(resolve(DEVNET, id, file), 'utf8')).join('\n');
    expect(placementProblems({ list: manifest, suites: onDisk, scripts, harnesses, programs, rootScripts: pkg.scripts, read, readSuite })).toEqual([]);
  });

  // ethers answers from its memory for a quarter of a second. A suite that moves the clock then reads the time from before.
  it('no connection to the chain under devnet/ remembers its answers', () => {
    const files = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
      const path = resolve(folder, entry.name);
      if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : files(path);
      return /\.[cm]?[jt]s$/.test(entry.name) ? [path] : [];
    });
    const connections = files(DEVNET).flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/\bnew (?:ethers\.)?(?:JsonRpc|GasMargin)Provider\([^;]*;/g)].map(([code]) => ({ file, code })));
    // devnetProvider() makes one, and bootstrap.cjs, which can't import it, makes its own. No other file does.
    expect(connections.map(({ file }) => relative(DEVNET, file)).sort(), 'use devnetProvider() from _bootstrap/gas-margin-provider.ts')
      .toEqual(['_bootstrap/bootstrap.cjs', '_bootstrap/gas-margin-provider.ts']);
    expect(connections.filter(({ code }) => !code.includes('cacheTimeout: -1'))).toEqual([]);
  });

  it('devnetProvider() asks the chain again for what it has just been told', async () => {
    let block = 0;
    const answer = ({ id, method }: { id: number; method: string }) =>
      ({ jsonrpc: '2.0', id, result: method === 'eth_blockNumber' ? `0x${(block += 1).toString(16)}` : '0x7a69' });
    const chain = createServer(async (request, response) => {
      const asked = await json(request) as Parameters<typeof answer>[0] | Parameters<typeof answer>[0][];
      response.end(JSON.stringify(Array.isArray(asked) ? asked.map(answer) : answer(asked)));
    }).listen(0, '127.0.0.1');
    await once(chain, 'listening');
    const provider = devnetProvider(`http://127.0.0.1:${(chain.address() as AddressInfo).port}`);
    try {
      expect([await provider.getBlockNumber(), await provider.getBlockNumber()]).toEqual([1, 2]);
    } finally {
      provider.destroy();
      chain.closeAllConnections();
      chain.close();
    }
  });

  // Harnesses that nobody type-checks go out of date in the same way.
  it('every tsconfig under devnet/ is checked by typecheck:devnet:suites or typecheck:devnet:harnesses', () => {
    const scriptsOf = (file: string) => (JSON.parse(readFileSync(file, 'utf8')) as { scripts?: Record<string, string> }).scripts ?? {};
    const tsconfigs = (folder: string): string[] => readdirSync(resolve(ROOT, folder), { withFileTypes: true }).flatMap((entry) => {
      const path = `${folder}/${entry.name}`;
      if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : tsconfigs(path);
      return /^tsconfig.*\.json$/.test(entry.name) ? [path] : [];
    });
    const files = tsconfigs('devnet');
    expect(files.length).toBeGreaterThan(5);
    const unchecked = uncheckedTsconfigs({
      files, rootScripts: scriptsOf(resolve(ROOT, 'package.json')), packageScripts: (folder) => scriptsOf(resolve(DEVNET, folder, 'package.json')),
    });
    expect(unchecked, `no type check runs for ${unchecked.join(', ')}: add a root script "typecheck:…" with "tsc --project <file>"`).toEqual([]);
  });
});
