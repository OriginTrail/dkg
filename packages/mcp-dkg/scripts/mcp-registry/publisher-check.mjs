// Usage: node publisher-check.mjs <server.json> <mcp-publisher>
// Runs the release command (promotion.mjs publish) with the real mcp-publisher
// against a stub npm and MCP Registry on localhost, to check what the release
// depends on:
//   - a retryable failure gets one publish request
//   - an identical existing listing succeeds, after a lookup of exactly the
//     listed name and version
//   - an existing listing with different content fails
// The publisher reads a placeholder token from a temporary home, so nothing
// is signed in and nothing leaves this machine.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { spawnOwnedTree } from '../../../../scripts/testing/owned-process.mjs';
import { releaseTarget } from './manifest.mjs';

const [file, publisher] = process.argv.slice(2);
if (!file || !publisher) {
  console.error('usage: node publisher-check.mjs <server.json> <mcp-publisher>');
  process.exit(2);
}
const listing = JSON.parse(readFileSync(file, 'utf8'));
const { version } = releaseTarget(listing);

const listedPath = `/v0/servers/${encodeURIComponent(listing.name)}/versions/${encodeURIComponent(version)}`;

const RUN_MS = 60_000;

/**
 * Runs one command with its own stub registry and publisher home.
 * @param {object} probe
 * @param {object} probe.failure Fields of the registry's reply to a publish request.
 * @param {object} [probe.existing] The listing already in the registry.
 * @param {string} probe.command
 * @param {string[]} probe.args
 * @returns {Promise<{ status: number | null, output: string, publishRequests: number, lookups: string[] }>}
 */
async function run({ failure, existing, command, args }) {
  let publishRequests = 0;
  /** @type {string[]} */
  const lookups = [];
  const stub = createServer((req, res) => {
    /** @param {number} status @param {object} body */
    const reply = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    req.resume();
    req.on('end', () => {
      if (req.url?.endsWith('/dist-tags')) return reply(200, { latest: version });
      if (req.method === 'POST' && req.url === '/v0/publish') {
        publishRequests += 1;
        return reply(400, { status: 400, detail: 'stub rejection', ...failure });
      }
      if (req.method === 'GET' && req.url?.startsWith('/v0/servers/')) lookups.push(req.url);
      if (req.method === 'GET' && req.url === listedPath && existing) {
        const now = new Date().toISOString();
        return reply(200, {
          server: existing,
          _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', statusChangedAt: now, publishedAt: now, updatedAt: now, isLatest: true } },
        });
      }
      return reply(404, { status: 404, detail: `unexpected ${req.method} ${req.url}` });
    });
  });
  const home = mkdtempSync(join(tmpdir(), 'mcp-publisher-home-'));
  try {
    await new Promise((ready) => stub.listen(0, '127.0.0.1', () => ready(undefined)));
    const address = /** @type {import('node:net').AddressInfo} */ (stub.address());
    const url = `http://127.0.0.1:${address.port}`;
    mkdirSync(join(home, '.config', 'mcp-publisher'), { recursive: true });
    writeFileSync(join(home, '.config', 'mcp-publisher', 'token.json'), JSON.stringify({ token: 'placeholder', method: 'none', registry: url }));
    // Owns the publisher too, which promotion.mjs starts.
    const owner = spawnOwnedTree(command, args, {
      env: { ...process.env, HOME: home, USERPROFILE: home, npm_config_registry: url },
      stdio: ['ignore', 'pipe', 'pipe'],
    }, { label: 'publisher' });
    try {
      const late = new AbortController();
      const exit = await Promise.race([owner.closed, delay(RUN_MS, undefined, { signal: late.signal })]);
      late.abort();
      const output = owner.stdout + owner.stderr;
      console.log(output);
      if (!exit) throw new Error(`the publisher did not finish in ${RUN_MS} ms`);
      if (exit.error) throw exit.error;
      return { status: exit.code, output, publishRequests, lookups };
    } finally {
      await owner.stop();
    }
  } finally {
    stub.close();
    rmSync(home, { recursive: true, force: true });
  }
}

const promotion = fileURLToPath(new URL('./promotion.mjs', import.meta.url));
const release = { command: process.execPath, args: [promotion, 'publish', file, publisher] };

const retryable = { code: 'package_version_not_found', retryable: true };
const once = await run({ failure: retryable, ...release });
assert.notEqual(once.status, 0, 'a retryable failure must fail the publish');
assert.match(once.output, /stub rejection/);
assert.equal(once.publishRequests, 1, 'a retryable failure must get one publish request');
// Control: the same failure is retried when retries are on (after 10 seconds).
const retried = await run({ failure: retryable, command: publisher, args: ['publish', '--retry-timeout=15s', file] });
assert.equal(retried.publishRequests, 2, 'control: the stub failure must be one the publisher retries');

const exists = { code: 'version_already_exists' };
const same = await run({ failure: exists, existing: listing, ...release });
assert.equal(same.status, 0, 'an identical existing listing must succeed');
assert.equal(same.publishRequests, 1);
assert.deepEqual(same.lookups, [listedPath], 'the publisher must look up exactly the listed name and version');

const different = await run({ failure: exists, existing: { ...listing, title: 'Different title' }, ...release });
assert.notEqual(different.status, 0, 'an existing listing with different content must fail');
assert.match(different.output, /different content/);
assert.deepEqual(different.lookups, [listedPath]);
console.log('OK the publisher makes one attempt and handles existing listings as the release expects');
