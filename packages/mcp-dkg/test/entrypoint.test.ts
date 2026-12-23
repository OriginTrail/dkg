import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { isEntrypoint } from '../src/index.js';

let dir: string;
let entry: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dkg-mcp-entrypoint-'));
  entry = join(dir, 'index.js');
  writeFileSync(entry, '');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

it('starts when argv[1] is the module file itself', () => {
  expect(isEntrypoint(pathToFileURL(entry).href, entry)).toBe(true);
});

it('starts when npm launches the bin through a symlink', (ctx) => {
  const link = join(dir, 'dkg-mcp');
  try {
    symlinkSync(entry, link);
  } catch {
    ctx.skip(); // Windows without symlink rights; npm uses .cmd shims there.
  }
  expect(isEntrypoint(pathToFileURL(entry).href, link)).toBe(true);
});

it('does not start when another script imports the module', () => {
  const umbrella = join(dir, 'cli.js');
  writeFileSync(umbrella, '');
  expect(isEntrypoint(pathToFileURL(entry).href, umbrella)).toBe(false);
  expect(isEntrypoint(pathToFileURL(entry).href, undefined)).toBe(false);
  expect(isEntrypoint(pathToFileURL(entry).href, join(dir, 'missing.js'))).toBe(false);
});
