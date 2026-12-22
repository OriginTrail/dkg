import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs release script, no type declarations
import { checkInitialize } from '../scripts/mcp-registry/initialize-check.mjs';
// @ts-expect-error plain .mjs release script, no type declarations
import { assertVersions, npmPackageSpec, renderServerJson } from '../scripts/mcp-registry/manifest.mjs';

// Checks for the scripts behind .github/workflows/publish-mcp-registry.yml.
const serverJson = JSON.parse(readFileSync(new URL('../../../server.json', import.meta.url), 'utf8'));
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/mcp-registry/${name}`, import.meta.url));
const raw = (mode: string, timeoutMs = 5_000) =>
  checkInitialize({ command: process.execPath, args: [fixture('raw-reply.mjs')], env: { MODE: mode }, timeoutMs });

describe('listing render', () => {
  it('writes the release into the listing and every package version', () => {
    const rendered = renderServerJson(serverJson, '99.1.2');
    expect(rendered.version).toBe('99.1.2');
    for (const p of rendered.packages) expect(p.version).toBe('99.1.2');
    expect(() => assertVersions(rendered, '99.1.2')).not.toThrow();
  });

  it.each(['latest', 'next', '^10.2.3', '10.2', 'v10.2.3'])('rejects %s as a version', (v) => {
    expect(() => renderServerJson(serverJson, v)).toThrow(/exact release/);
  });

  it('rejects a listing where only one version field was bumped', () => {
    const stale = { ...serverJson, version: '99.1.3', packages: serverJson.packages.map((p: object) => ({ ...p, version: '99.1.2' })) };
    expect(() => assertVersions(stale, '99.1.3')).toThrow(/every version field/);
  });

  it("takes the npx target from the listing's npm entry", () => {
    const renamed = renderServerJson(
      { ...serverJson, packages: serverJson.packages.map((p: object) => ({ ...p, identifier: '@example/other-server' })) },
      '1.0.0',
    );
    expect(npmPackageSpec(renamed)).toBe('@example/other-server@1.0.0');
    expect(npmPackageSpec(renderServerJson(serverJson, '1.0.0'))).toBe(`${serverJson.packages[0].identifier}@1.0.0`);
  });
});

describe('initialize check', { timeout: 20_000 }, () => {
  it('accepts a real MCP server', async () => {
    const info = await checkInitialize({ command: process.execPath, args: [fixture('valid-server.mjs')], timeoutMs: 15_000 });
    expect(info.name).toBe('fixture');
  });

  it('accepts a complete raw reply (control for the cases below)', async () => {
    await expect(raw('valid')).resolves.toMatchObject({ name: 'raw-fixture' });
  });

  it('allows logging on stderr', async () => {
    await expect(raw('stderr-noise')).resolves.toMatchObject({ name: 'raw-fixture' });
  });

  it('rejects a reply missing a required initialize field, by schema', async () => {
    await expect(raw('missing-field')).rejects.toThrow(/protocolVersion/);
  });

  it('rejects plain text on stdout before a valid reply', async () => {
    await expect(raw('stdout-noise')).rejects.toThrow(/JSON|Unexpected token/);
  });

  it('times out on a reply without its terminating newline', async () => {
    await expect(raw('no-newline', 1_500)).rejects.toThrow(/timed out/i);
  });

  it('times out on a server that never answers', async () => {
    await expect(raw('silent', 1_500)).rejects.toThrow(/timed out/i);
  });

  it('fails when the server exits before answering', async () => {
    await expect(raw('exit')).rejects.toThrow(/closed/i);
  });
});
