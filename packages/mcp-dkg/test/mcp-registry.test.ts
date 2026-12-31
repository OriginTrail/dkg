import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { checkInitialize } from '../scripts/mcp-registry/initialize-check.mjs';
import { loadConfig } from '../src/config.js';
import {
  assertRenderedFor,
  releaseTarget,
  renderServerJson,
  smokeTarget,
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

describe('remote node setup in server.json', () => {
  const root = mkdtempSync(join(tmpdir(), 'dkg-mcp-remote-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  afterEach(() => vi.unstubAllEnvs());

  // The settings that setup needs, and that clients offer from the listing.
  const inputs = (listing: Listing) =>
    Object.fromEntries((listing.packages?.[0].environmentVariables ?? []).map((v) => [v.name, v.isSecret === true]));

  it('is offered by the rendered listing, with the token marked as secret', () => {
    expect(inputs(renderServerJson(serverJson, '99.1.2').listing)).toEqual({ DKG_HOME: false, DKG_API: false, DKG_TOKEN: true });
  });

  it('sends only the remote token to the remote URL, even inside a workspace with its own token', () => {
    mkdirSync(join(root, '.dkg'));
    writeFileSync(join(root, '.dkg/config.yaml'), 'node:\n  tokenFile: local-token\n');
    writeFileSync(join(root, '.dkg/local-token'), 'local');
    mkdirSync(join(root, 'empty-home'));
    for (const name of ['DEVNET_API', 'DEVNET_TOKEN', 'DKG_AUTH']) vi.stubEnv(name, undefined);
    vi.stubEnv('DKG_API', 'https://node.example');
    vi.stubEnv('DKG_TOKEN', 'remote');
    // DKG_API and DKG_TOKEN are enough: the workspace token is for this computer.
    vi.stubEnv('DKG_HOME', undefined);
    expect(loadConfig(root)).toMatchObject({ api: 'https://node.example', token: 'remote' });
    vi.stubEnv('DKG_HOME', join(root, 'empty-home'));
    expect(loadConfig(root)).toMatchObject({ api: 'https://node.example', token: 'remote' });
  });
});

describe('listing render', () => {
  it('writes the release into the listing and its npm entry, and changes nothing else', () => {
    const { listing } = renderServerJson(serverJson, '99.1.2');
    const [npm] = serverJson.packages ?? [];
    expect(listing).toEqual({ ...serverJson, version: '99.1.2', packages: [{ ...npm, version: '99.1.2' }] });
  });

  it.each([
    ['a second package', { packages: [...(serverJson.packages ?? []), { registryType: 'oci', identifier: 'example/image', version: '1.0.0' }] }],
    ['a remote endpoint', { remotes: [{ type: 'streamable-http', url: 'https://example.com/mcp' }] }],
  ])('refuses a listing with %s, which the smoke check does not cover', (_label, extra) => {
    expect(() => renderServerJson({ ...serverJson, ...extra }, '99.1.2')).toThrow(/offers more than/);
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

  it("takes the release target from the listing's npm entry", () => {
    const renamed = { ...serverJson, packages: (serverJson.packages ?? []).map((p) => ({ ...p, identifier: '@example/other-server' })) };
    expect(renderServerJson(renamed, '1.0.0').target).toEqual({ identifier: '@example/other-server', version: '1.0.0', spec: '@example/other-server@1.0.0' });
  });

  it.each(['pkg & calc', '--call', '../local', 'git+https://example.com/x', '@scope', 'a/b', undefined, null])('refuses %s as an npm package name', (identifier) => {
    const packages = (serverJson.packages ?? []).map((p) => ({ ...p, identifier: identifier as string, version: '1.0.0' }));
    const listing = { ...serverJson, version: '1.0.0', packages };
    expect(() => renderServerJson(listing, '1.0.0')).toThrow(/not an npm package name/);
    expect(() => smokeTarget(listing)).toThrow(/not an npm package name/);
  });

  it('refuses a release target from a listing that is not rendered', () => {
    const unversioned = { ...serverJson, packages: (serverJson.packages ?? []).map(({ version: _v, ...p }) => p) };
    expect(() => releaseTarget(unversioned)).toThrow(/no exact version/);
  });
});

describe('launch options', () => {
  it.each([
    ['packageArguments', [{ type: 'positional', value: 'help' }]],
    ['runtimeArguments', [{ type: 'named', name: '--quiet' }]],
    ['runtimeHint', 'bunx'],
    ['transport', { type: 'streamable-http', url: 'https://example.com/mcp' }],
    ['transport', undefined],
    ['environmentVariables', [{ name: 'NODE_OPTIONS', value: '--require=/missing.cjs' }]],
    ['environmentVariables', [{ name: 'DKG_API', default: 'http://127.0.0.1:12345' }]],
  ])('refuses to render a listing with %s, which the smoke check does not cover', (field, value) => {
    const packages = (serverJson.packages ?? []).map((p) => ({ ...p, [field]: value }));
    expect(() => renderServerJson({ ...serverJson, packages }, '1.0.0')).toThrow(new RegExp(`sets ${field}`));
  });
});

describe('publish preflight', () => {
  it('accepts a listing rendered for the release and leaves it untouched', () => {
    const { listing } = renderServerJson(serverJson, '99.1.2');
    const before = JSON.stringify(listing);
    expect(assertRenderedFor(listing, '99.1.2')).toMatchObject({ identifier: packageJson.name, version: '99.1.2', spec: `${packageJson.name}@99.1.2` });
    expect(JSON.stringify(listing)).toBe(before);
  });

  it('rejects a listing rendered for another release', () => {
    const { listing } = renderServerJson(serverJson, '99.1.2');
    expect(() => assertRenderedFor(listing, '99.1.3')).toThrow(/not rendered for 99\.1\.3/);
  });

  it('rejects a listing where one package version differs', () => {
    const { listing } = renderServerJson(serverJson, '99.1.2');
    const stale = { ...listing, packages: listing.packages.map((p) => ({ ...p, version: '99.1.1' })) };
    expect(() => assertRenderedFor(stale, '99.1.2')).toThrow(/not rendered/);
  });

  it('rejects a listing where only a non-npm package version differs', () => {
    const { listing } = renderServerJson(serverJson, '99.1.2');
    const mixed = { ...listing, packages: [...listing.packages, { registryType: 'oci', identifier: 'example/image', version: '99.1.1' }] };
    expect(() => assertRenderedFor(mixed, '99.1.2')).toThrow(/not rendered/);
  });
});

const RECEIVE_CHECK = fileURLToPath(new URL('../scripts/mcp-registry/receive-check.mjs', import.meta.url));
const PROMOTION = fileURLToPath(new URL('../scripts/mcp-registry/promotion.mjs', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'dkg-mcp-registry-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const writeListing = (name: string, listing: object) => {
  const file = join(scratch, name);
  writeFileSync(file, `${JSON.stringify(listing, null, 2)}\n`);
  return file;
};
const sha256 = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');
// Collects a script's result without blocking the event loop, so an
// in-process stub server can answer it.
const finished = (child: ChildProcess) =>
  new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => (stdout += chunk));
    child.stderr?.on('data', (chunk) => (stderr += chunk));
    child.on('close', (status) => done({ status, stdout, stderr }));
  });

describe('receive-check.mjs', () => {
  const { listing } = renderServerJson(serverJson, '99.1.2');
  const validated = writeListing('validated.json', listing);
  const digest = sha256(validated);
  const receive = (version: string, file: string) => finished(spawn(process.execPath, [RECEIVE_CHECK, digest, version, file]));

  it('accepts the validated file for its release', async () => {
    const run = await receive('99.1.2', validated);
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
  });

  it('rejects a same-version file with different bytes', async () => {
    const changed = writeListing('changed.json', { ...listing, title: 'Changed title' });
    const run = await receive('99.1.2', changed);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/not the validated listing/);
  });

  it('rejects the same JSON with different whitespace', async () => {
    const reformatted = join(scratch, 'reformatted.json');
    writeFileSync(reformatted, `${readFileSync(validated, 'utf8')}\n`);
    expect(JSON.parse(readFileSync(reformatted, 'utf8'))).toEqual(listing);
    const run = await receive('99.1.2', reformatted);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/not the validated listing/);
  });

  it('rejects the validated file for another release', async () => {
    const run = await receive('99.1.3', validated);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/not rendered for 99\.1\.3/);
  });
});

describe('promotion.mjs', () => {
  // A stub npm registry that records the requested path and serves the
  // dist-tags given for the test.
  const requested: string[] = [];
  let tags: Record<string, string> = {};
  const registry = createServer((req, res) => {
    requested.push(req.url ?? '');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(tags));
  });
  const listingFile = writeListing('promoted.json', renderServerJson(serverJson, '10.2.4').listing);
  const serve = async (distTags: Record<string, string>) => {
    tags = distTags;
    requested.length = 0;
    if (!registry.listening) await new Promise<void>((ready) => registry.listen(0, '127.0.0.1', ready));
    const { port } = registry.address() as AddressInfo;
    return { ...process.env, npm_config_registry: `http://127.0.0.1:${port}/` };
  };
  const promoted = async (distTags: Record<string, string>) =>
    finished(spawn(process.execPath, [PROMOTION, 'check', listingFile], { env: await serve(distTags) }));
  // Runs `publish` with Node as the publisher: Node runs the script called
  // `publish` in the working directory with the rest of the arguments, which
  // records them.
  const publisherDir = join(scratch, 'publisher');
  mkdirSync(publisherDir);
  writeFileSync(join(publisherDir, 'publish'), "require('fs').appendFileSync(process.env.CALLS, JSON.stringify(process.argv.slice(2)) + '\\n'); process.exitCode = Number(process.env.EXIT_CODE);\n");
  const publish = async (distTags: Record<string, string>, exitCode = 0) => {
    const calls = join(scratch, 'publisher-calls.jsonl');
    writeFileSync(calls, '');
    const run = await finished(spawn(process.execPath, [PROMOTION, 'publish', listingFile, process.execPath], {
      cwd: publisherDir,
      env: { ...(await serve(distTags)), CALLS: calls, EXIT_CODE: String(exitCode) },
    }));
    const lines = readFileSync(calls, 'utf8').split('\n').filter(Boolean);
    return { ...run, calls: lines.map((line) => JSON.parse(line) as string[]) };
  };
  afterAll(() => registry.close());
  const expectedPath = `/-/package/${packageJson.name.replaceAll('/', '%2F')}/dist-tags`;

  it('passes when "latest" is the listed version', async () => {
    const run = await promoted({ latest: '10.2.4', canary: '10.2.4' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(requested).toEqual([expectedPath]);
  });

  it('fails when the listed version is only on canary', async () => {
    const run = await promoted({ latest: '10.2.3', canary: '10.2.4' });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/10\.2\.4 is not promoted: npm dist-tag "latest" is 10\.2\.3/);
    expect(requested).toEqual([expectedPath]);
  });

  it('fails when the package has no "latest" tag', async () => {
    const run = await promoted({ canary: '10.2.4' });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/"latest" is unset/);
  });

  it('refuses a publisher in check mode', async () => {
    const run = await finished(spawn(process.execPath, [PROMOTION, 'check', listingFile, process.execPath]));
    expect(run.status).toBe(2);
    expect(run.stderr).toMatch(/^usage:/);
  });

  it('publishes the listing once, without publisher retries, when it is on "latest"', async () => {
    const run = await publish({ latest: '10.2.4' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.calls).toEqual([['--skip-existing', '--retry-timeout=0', listingFile]]);
  });

  it('never starts the publisher when "latest" has moved', async () => {
    const run = await publish({ latest: '10.2.5' });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/not promoted/);
    expect(run.calls).toEqual([]);
  });

  it('fails when the publisher fails, after one attempt', async () => {
    const run = await publish({ latest: '10.2.4' }, 7);
    expect(run.status).toBe(7);
    expect(run.calls).toHaveLength(1);
  });
});

describe('smoke.mjs', { timeout: 30_000 }, () => {
  // A fake npx first on PATH, in a directory with spaces. It exits 3 unless
  // it gets exactly `--yes <expected spec>`, and otherwise starts the raw MCP
  // fixture as a separate process, as npx does, and records its pid.
  const shimDir = mkdtempSync(join(tmpdir(), 'dkg mcp npx shim '));
  afterAll(() => rmSync(shimDir, { recursive: true, force: true }));
  const pidFile = join(shimDir, 'server.pid');
  const npx = process.platform === 'win32' ? join(shimDir, 'node_modules/npm/bin/npx-cli.js') : join(shimDir, 'npx');
  mkdirSync(dirname(npx), { recursive: true });
  writeFileSync(npx, `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== '--yes' || args[1] !== process.env.EXPECTED_SPEC) process.exit(3);
const server = require('child_process').spawn(process.execPath, [process.env.FIXTURE], { stdio: 'inherit' });
require('fs').writeFileSync(process.env.PID_FILE, String(server.pid));
server.on('exit', (code) => process.exit(code ?? 1));
`);
  chmodSync(npx, 0o755);
  const listed = (identifier: string, version: string) => {
    const packages = (serverJson.packages ?? []).map((p) => ({ ...p, identifier }));
    const file = join(shimDir, 'server.json');
    writeFileSync(file, JSON.stringify(renderServerJson({ ...serverJson, packages }, version).listing));
    return file;
  };
  const smoke = (listingFile: string, expectedSpec: string, mode = 'valid') =>
    spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/mcp-registry/smoke.mjs', import.meta.url)), listingFile], {
      env: {
        ...process.env,
        PATH: `${shimDir}${delimiter}${process.env.PATH ?? ''}`,
        EXPECTED_SPEC: expectedSpec,
        PID_FILE: pidFile,
        FIXTURE: fixture('raw-reply.mjs'),
        MODE: mode,
      },
      encoding: 'utf8',
      timeout: 25_000,
    });

  it.each([
    [packageJson.name as string, '99.1.2'],
    ['@example/other-server', '99.1.3'],
  ])('launches npx with exactly --yes %s@%s from the listing', (identifier, version) => {
    const run = smoke(listed(identifier, version), `${identifier}@${version}`);
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(`OK npx --yes ${identifier}@${version}`);
  });

  it('fails when npx gets a different package spec', () => {
    const run = smoke(listed(packageJson.name, '99.1.2'), `${packageJson.name}@99.1.1`);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/start-up check failed/);
  });

  it('fails when the launched server does not complete the MCP exchange', () => {
    const run = smoke(listed(packageJson.name, '99.1.2'), `${packageJson.name}@99.1.2`, 'exit-on-initialized');
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/start-up check failed/);
  });

  it('fails when the launcher keeps stdout open for a server that stopped answering', () => {
    const run = smoke(listed(packageJson.name, '99.1.2'), `${packageJson.name}@99.1.2`, 'mute-after-ping');
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/timed out/i);
  });

  it('leaves no server behind when it outlives stdin and SIGTERM', async () => {
    const run = smoke(listed(packageJson.name, '99.1.2'), `${packageJson.name}@99.1.2`, 'stay-alive');
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await expect.poll(() => {
      try {
        return process.kill(pid, 0);
      } catch (err) {
        return (err as NodeJS.ErrnoException).code;
      }
    }, { timeout: 3_000 }).toBe('ESRCH');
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

  it('fails when the server exits with an error right after a valid ping reply', async () => {
    await expect(raw('exit-after-ping')).rejects.toThrow(/closed \(code 1/);
  });

  it('fails when the server exits cleanly right after a valid ping reply', async () => {
    await expect(raw('clean-exit-after-ping')).rejects.toThrow(/closed \(code 0/);
  });

  // A Node process on Windows can't fully close its own stdout.
  if (process.platform !== 'win32') {
    it('fails when the server closes stdout after a valid ping reply', async () => {
      await expect(raw('eof-after-ping')).rejects.toThrow(/closed its stdout/);
    });

    it('fails when the server closes stdout behind a launcher that keeps it open', async () => {
      const launcher = "require('child_process').spawn(process.execPath, [process.argv[1]], { stdio: 'inherit' }).on('exit', (code) => process.exit(code ?? 1))";
      await expect(checkInitialize({ command: process.execPath, args: ['-e', launcher, fixture('raw-reply.mjs')], env: { MODE: 'eof-after-ping' }, timeoutMs: 5_000 })).rejects.toThrow(/start-up check failed/);
    });
  }

  it('fails when the server ends its output with text without a newline', async () => {
    await expect(raw('tail-at-shutdown')).rejects.toThrow(/unterminated/);
  });
});
