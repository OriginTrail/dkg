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
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readReleaseTarget } from './manifest.mjs';

const [file, publisher] = process.argv.slice(2);
if (!file || !publisher) {
  console.error('usage: node publisher-check.mjs <server.json> <mcp-publisher>');
  process.exit(2);
}
const listing = JSON.parse(readFileSync(file, 'utf8'));
const { version } = readReleaseTarget(file);

/** @type {{ failure: object, existing?: object }} */
let scenario = { failure: {} };
let publishRequests = 0;
/** @type {string[]} */
let lookups = [];
const listedPath = `/v0/servers/${encodeURIComponent(listing.name)}/versions/${encodeURIComponent(version)}`;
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
      return reply(400, { status: 400, detail: 'stub rejection', ...scenario.failure });
    }
    if (req.method === 'GET' && req.url?.startsWith('/v0/servers/')) lookups.push(req.url);
    if (req.method === 'GET' && req.url === listedPath && scenario.existing) {
      const now = new Date().toISOString();
      return reply(200, {
        server: scenario.existing,
        _meta: { 'io.modelcontextprotocol.registry/official': { status: 'active', statusChangedAt: now, publishedAt: now, updatedAt: now, isLatest: true } },
      });
    }
    return reply(404, { status: 404, detail: `unexpected ${req.method} ${req.url}` });
  });
});
await new Promise((ready) => stub.listen(0, '127.0.0.1', () => ready(undefined)));
const address = /** @type {import('node:net').AddressInfo} */ (stub.address());
const url = `http://127.0.0.1:${address.port}`;
const home = mkdtempSync(join(tmpdir(), 'mcp-publisher-home-'));
mkdirSync(join(home, '.config', 'mcp-publisher'), { recursive: true });
writeFileSync(join(home, '.config', 'mcp-publisher', 'token.json'), JSON.stringify({ token: 'placeholder', method: 'none', registry: url }));

/** @param {string} command @param {string[]} args @returns {Promise<{ status: number | null, output: string, requests: number }>} */
const run = (command, args) => {
  publishRequests = 0;
  lookups = [];
  return new Promise((done, fail) => {
    const child = spawn(command, args, { env: { ...process.env, HOME: home, USERPROFILE: home, npm_config_registry: url }, timeout: 60_000 });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('error', fail);
    child.on('close', (status) => {
      console.log(output);
      done({ status, output, requests: publishRequests });
    });
  });
};
const promotion = fileURLToPath(new URL('./promotion.mjs', import.meta.url));
const publish = () => run(process.execPath, [promotion, 'publish', file, publisher]);

try {
  scenario = { failure: { code: 'package_version_not_found', retryable: true } };
  const once = await publish();
  assert.notEqual(once.status, 0, 'a retryable failure must fail the publish');
  assert.match(once.output, /stub rejection/);
  assert.equal(once.requests, 1, 'a retryable failure must get one publish request');
  // Control: the same failure is retried when retries are on (after 10 seconds).
  const retried = await run(publisher, ['publish', '--retry-timeout=15s', file]);
  assert.equal(retried.requests, 2, 'control: the stub failure must be one the publisher retries');

  scenario = { failure: { code: 'version_already_exists' }, existing: listing };
  const same = await publish();
  assert.equal(same.status, 0, 'an identical existing listing must succeed');
  assert.equal(same.requests, 1);
  assert.deepEqual(lookups, [listedPath], 'the publisher must look up exactly the listed name and version');

  scenario = { failure: { code: 'version_already_exists' }, existing: { ...listing, title: 'Different title' } };
  const different = await publish();
  assert.notEqual(different.status, 0, 'an existing listing with different content must fail');
  assert.match(different.output, /different content/);
  assert.deepEqual(lookups, [listedPath]);
  console.log('OK the publisher makes one attempt and handles existing listings as the release expects');
} finally {
  stub.close();
  rmSync(home, { recursive: true, force: true });
}
