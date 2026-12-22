import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { checkInitialize } from '../scripts/mcp-registry/initialize-check.mjs';
import {
  assertPromoted,
  assertRenderedFor,
  npmPackageSpec,
  renderServerJson,
  type Listing,
} from '../scripts/mcp-registry/manifest.mjs';

// Checks for the scripts behind .github/workflows/publish-mcp-registry.yml.
const serverJson: Listing = JSON.parse(readFileSync(new URL('../../../server.json', import.meta.url), 'utf8'));
const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/mcp-registry/${name}`, import.meta.url));
const raw = (mode: string, timeoutMs = 5_000) =>
  checkInitialize({ command: process.execPath, args: [fixture('raw-reply.mjs')], env: { MODE: mode }, timeoutMs });

describe('server.json', () => {
  it('lists this package under the MCP Registry name it declares', () => {
    expect(serverJson.name).toBe(packageJson.mcpName);
    const npm = (serverJson.packages ?? []).filter((p) => p.registryType === 'npm');
    expect(npm).toHaveLength(1);
    expect(npm[0].identifier).toBe(packageJson.name);
  });
});

describe('listing render', () => {
  it('writes the release into the listing and every package version', () => {
    const { listing, npmSpec } = renderServerJson(serverJson, '99.1.2');
    expect(listing.version).toBe('99.1.2');
    expect(listing.packages?.length).toBeGreaterThan(0);
    for (const p of listing.packages ?? []) expect(p.version).toBe('99.1.2');
    expect(npmSpec).toBe(`${packageJson.name}@99.1.2`);
  });

  it('rewrites every package entry, not only the npm one', () => {
    const withTwo = { ...serverJson, packages: [...(serverJson.packages ?? []), { registryType: 'oci', identifier: 'example/image', version: '1.0.0' }] };
    const { listing } = renderServerJson(withTwo, '99.1.2');
    expect(listing.packages?.map((p) => p.version)).toEqual(['99.1.2', '99.1.2']);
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
    const renamed = { ...serverJson, packages: (serverJson.packages ?? []).map((p) => ({ ...p, identifier: '@example/other-server' })) };
    expect(renderServerJson(renamed, '1.0.0').npmSpec).toBe('@example/other-server@1.0.0');
    expect(npmPackageSpec(renderServerJson(renamed, '1.0.0').listing)).toBe('@example/other-server@1.0.0');
  });
});

describe('publish preflight', () => {
  it('accepts a listing rendered for the release and leaves it untouched', () => {
    const { listing } = renderServerJson(serverJson, '99.1.2');
    const before = JSON.stringify(listing);
    expect(assertRenderedFor(listing, '99.1.2')).toBe(`${packageJson.name}@99.1.2`);
    expect(JSON.stringify(listing)).toBe(before);
  });

  it('rejects a listing rendered for another release', () => {
    const { listing } = renderServerJson(serverJson, '99.1.2');
    expect(() => assertRenderedFor(listing, '99.1.3')).toThrow(/not rendered for 99\.1\.3/);
  });

  it('rejects a listing where one package version differs', () => {
    const { listing } = renderServerJson(serverJson, '99.1.2');
    const stale = { ...listing, packages: (listing.packages ?? []).map((p) => ({ ...p, version: '99.1.1' })) };
    expect(() => assertRenderedFor(stale, '99.1.2')).toThrow(/not rendered/);
  });

  it('requires the npm "latest" dist-tag to point at the release', () => {
    expect(() => assertPromoted({ latest: '10.2.4', canary: '10.2.4' }, 'pkg', '10.2.4')).not.toThrow();
    expect(() => assertPromoted({ latest: '10.2.3', canary: '10.2.4' }, 'pkg', '10.2.4')).toThrow(/not promoted.*latest.*10\.2\.3/);
    expect(() => assertPromoted({ canary: '10.2.4' }, 'pkg', '10.2.4')).toThrow(/unset/);
  });
});

describe('smoke.mjs', { timeout: 30_000 }, () => {
  // A fake npx first on PATH: it exits 3 unless it gets exactly
  // `--yes <expected spec>`, and otherwise serves the raw MCP fixture.
  const shimDir = mkdtempSync(join(tmpdir(), 'dkg-mcp-npx-shim-'));
  afterAll(() => rmSync(shimDir, { recursive: true, force: true }));
  if (process.platform === 'win32') {
    writeFileSync(join(shimDir, 'npx.cmd'), '@echo off\r\nif not "%~1"=="--yes" exit /b 3\r\nif not "%~2"=="%EXPECTED_SPEC%" exit /b 3\r\n"%NODE_BIN%" "%FIXTURE%"\r\n');
  } else {
    writeFileSync(join(shimDir, 'npx'), '#!/bin/sh\n[ "$1" = "--yes" ] && [ "$2" = "$EXPECTED_SPEC" ] || exit 3\nexec "$NODE_BIN" "$FIXTURE"\n');
    chmodSync(join(shimDir, 'npx'), 0o755);
  }
  const listingFile = join(shimDir, 'server.json');
  writeFileSync(listingFile, JSON.stringify(renderServerJson(serverJson, '99.1.2').listing));
  const smoke = (expectedSpec: string, mode = 'valid') =>
    spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/mcp-registry/smoke.mjs', import.meta.url)), listingFile], {
      env: {
        ...process.env,
        PATH: `${shimDir}${delimiter}${process.env.PATH ?? ''}`,
        EXPECTED_SPEC: expectedSpec,
        NODE_BIN: process.execPath,
        FIXTURE: fixture('raw-reply.mjs'),
        MODE: mode,
      },
      encoding: 'utf8',
      timeout: 25_000,
    });

  it('launches npx with the exact name@version from the listing', () => {
    const run = smoke(`${packageJson.name}@99.1.2`);
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(`OK ${packageJson.name}@99.1.2`);
  });

  it('fails when npx gets a different package spec', () => {
    const run = smoke(`${packageJson.name}@99.1.1`);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/start-up check failed/);
  });

  it('fails when the launched server does not complete the MCP exchange', () => {
    const run = smoke(`${packageJson.name}@99.1.2`, 'exit-on-initialized');
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/start-up check failed/);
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
