import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs release script, no type declarations
import { checkInitialize } from '../scripts/mcp-registry/initialize-check.mjs';
// @ts-expect-error plain .mjs release script, no type declarations
import { npmPackageSpec, renderServerJson } from '../scripts/mcp-registry/manifest.mjs';

// Checks for the scripts behind .github/workflows/publish-mcp-registry.yml.
const serverJson = JSON.parse(readFileSync(new URL('../../../server.json', import.meta.url), 'utf8'));
const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/mcp-registry/${name}`, import.meta.url));
const raw = (mode: string, timeoutMs = 5_000) =>
  checkInitialize({ command: process.execPath, args: [fixture('raw-reply.mjs')], env: { MODE: mode }, timeoutMs });

describe('server.json', () => {
  it('lists this package under the MCP Registry name it declares', () => {
    expect(serverJson.name).toBe(packageJson.mcpName);
    const npm = serverJson.packages.filter((p: { registryType: string }) => p.registryType === 'npm');
    expect(npm).toHaveLength(1);
    expect(npm[0].identifier).toBe(packageJson.name);
  });
});

describe('listing render', () => {
  it('writes the release into the listing and every package version', () => {
    const { listing, npmSpec } = renderServerJson(serverJson, '99.1.2');
    expect(listing.version).toBe('99.1.2');
    expect(listing.packages.length).toBeGreaterThan(0);
    for (const p of listing.packages) expect(p.version).toBe('99.1.2');
    expect(npmSpec).toBe(`${packageJson.name}@99.1.2`);
  });

  it('rewrites every package entry, not only the npm one', () => {
    const withTwo = { ...serverJson, packages: [...serverJson.packages, { registryType: 'oci', identifier: 'example/image', version: '1.0.0' }] };
    const { listing } = renderServerJson(withTwo, '99.1.2');
    expect(listing.packages.map((p: { version: string }) => p.version)).toEqual(['99.1.2', '99.1.2']);
  });

  it.each(['latest', 'next', '^10.2.3', '10.2', 'v10.2.3'])('rejects %s as a version', (v) => {
    expect(() => renderServerJson(serverJson, v)).toThrow(/exact release/);
  });

  it.each([
    ['no npm entry', [{ registryType: 'oci', identifier: 'example/image', version: '1.0.0' }]],
    ['two npm entries', [{ registryType: 'npm', identifier: 'a', version: '1' }, { registryType: 'npm', identifier: 'b', version: '1' }]],
  ])('rejects a listing with %s', (_label, packages) => {
    expect(() => renderServerJson({ ...serverJson, packages }, '1.0.0')).toThrow(/exactly one npm package/);
  });

  it("takes the npx target from the listing's npm entry", () => {
    const renamed = { ...serverJson, packages: serverJson.packages.map((p: object) => ({ ...p, identifier: '@example/other-server' })) };
    expect(renderServerJson(renamed, '1.0.0').npmSpec).toBe('@example/other-server@1.0.0');
    expect(npmPackageSpec(renderServerJson(renamed, '1.0.0').listing)).toBe('@example/other-server@1.0.0');
  });
});

describe('start-up check', { timeout: 20_000 }, () => {
  it('accepts a real MCP server', async () => {
    const info = await checkInitialize({ command: process.execPath, args: [fixture('valid-server.mjs')], timeoutMs: 15_000 });
    expect(info.name).toBe('fixture');
  });

  it('accepts a complete raw exchange (control for the cases below)', async () => {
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

  it('fails when the server exits on the initialized notification', async () => {
    await expect(raw('exit-on-initialized')).rejects.toThrow(/closed/i);
  });

  it('fails when the server writes plain text to stdout on the initialized notification', async () => {
    await expect(raw('noise-on-initialized')).rejects.toThrow(/JSON|Unexpected token/);
  });
});
