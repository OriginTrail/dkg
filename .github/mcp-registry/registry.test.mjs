// Checks for the MCP Registry workflow. Run with: node --test registry.test.mjs
// (needs @modelcontextprotocol/sdk resolvable from this folder).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkInitialize } from './initialize-check.mjs';
import { assertVersions, npmPackageSpec, renderServerJson } from './manifest.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const serverJson = JSON.parse(readFileSync(process.env.SERVER_JSON ?? join(here, '../../server.json'), 'utf8'));
const fixture = (name) => join(here, 'fixtures', name);

test('render writes the release into the listing and every package version', () => {
  const rendered = renderServerJson(serverJson, '99.1.2');
  assert.equal(rendered.version, '99.1.2');
  for (const p of rendered.packages) assert.equal(p.version, '99.1.2');
  assertVersions(rendered, '99.1.2');
});

test('render rejects dist-tags and ranges', () => {
  for (const v of ['latest', 'next', '^10.2.3', '10.2', 'v10.2.3']) {
    assert.throws(() => renderServerJson(serverJson, v), /exact release/);
  }
});

test('assertVersions rejects a one-field bump', () => {
  const stale = { ...serverJson, version: '99.1.3', packages: serverJson.packages.map((p) => ({ ...p, version: '99.1.2' })) };
  assert.throws(() => assertVersions(stale, '99.1.3'), /every version field/);
});

test('the npx target comes from the listing\'s npm entry', () => {
  const renamed = renderServerJson(
    { ...serverJson, packages: serverJson.packages.map((p) => ({ ...p, identifier: '@example/other-server' })) },
    '1.0.0',
  );
  assert.equal(npmPackageSpec(renamed), '@example/other-server@1.0.0');
  assert.equal(npmPackageSpec(renderServerJson(serverJson, '1.0.0')), `${serverJson.packages[0].identifier}@1.0.0`);
});

test('initialize check accepts a real MCP server', async () => {
  const info = await checkInitialize({ command: process.execPath, args: [fixture('valid-server.mjs')], timeoutMs: 15_000 });
  assert.equal(info.name, 'fixture');
});

for (const [mode, reason] of [
  ['empty-result', /./],
  ['no-newline', /no initialize reply/],
  ['exit', /exited before completing initialize/],
]) {
  test(`initialize check rejects a server that replies with ${mode}`, async () => {
    await assert.rejects(
      checkInitialize({ command: process.execPath, args: [fixture('raw-reply.mjs')], env: { MODE: mode }, timeoutMs: 3_000 }),
      reason,
    );
  });
}
