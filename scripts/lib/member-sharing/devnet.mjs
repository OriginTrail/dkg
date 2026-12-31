// Access to a running devnet for the issue-3251 member-sharing suite
// (scripts/devnet-test-issue-3251-member-sharing.mjs): the nodes' API, the
// devnet's own script, its node folders and their logs. Nothing here knows
// the scenario.

import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const brief = answer => `HTTP ${answer.status} ${answer.text.replace(/\s+/g, ' ').slice(0, 240)}`;
export const lastLines = text => text.split('\n').slice(-3).join(' | ').slice(0, 300);

/** Polls until `check` answers { ok: true } or the time is up; returns the last answer, never asks twice for it. */
export async function waitFor(check, ms, everyMs = 1000) {
  const end = Date.now() + ms;
  let last = { ok: false, why: 'not asked' };
  for (;;) {
    last = await check();
    if (last.ok || Date.now() + everyMs > end) return last;
    await sleep(everyMs);
  }
}

function readToken(file) {
  try {
    return readFileSync(file, 'utf8').split('\n').map(line => line.trim()).find(line => line && !line.startsWith('#')) ?? '';
  } catch { return ''; }
}

// A node is its number, or a node record that carries it.
const numberOf = node => (typeof node === 'object' && node !== null ? node.number : node);

/**
 * The devnet under `dir`, run by `<repoRoot>/scripts/devnet.sh`. The admin
 * token is `adminToken`, or node 1's.
 */
export function openDevnet({ repoRoot, dir, apiPortBase, libp2pPortBase, adminToken }) {
  const token = adminToken || readToken(join(dir, 'node1', 'auth.token'));
  const script = join(repoRoot, 'scripts/devnet.sh');
  const nodeDir = node => join(dir, `node${numberOf(node)}`);
  const nodeConfig = node => {
    try { return JSON.parse(readFileSync(join(nodeDir(node), 'config.json'), 'utf8')); } catch { return null; }
  };
  // The API ports given to temporary nodes whose usual one is in use: node number -> port.
  const givenPorts = new Map();
  /**
   * A node's API port: what its config.json names (also for a node an earlier
   * run left), before it has one the port it was given, else the usual one.
   */
  const apiPort = node => nodeConfig(node)?.apiPort ?? givenPorts.get(numberOf(node)) ?? apiPortBase + numberOf(node) - 1;

  async function api(node, method, path, body, { token: bearer = token, timeoutMs = 60_000 } = {}) {
    try {
      const response = await fetch(`http://127.0.0.1:${apiPort(node)}${path}`, {
        method,
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await response.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      return { status: response.status, json, text, retryAfter: response.headers.get('retry-after') };
    } catch (error) {
      // fetch hides why in `cause`: a node that was gone (ECONNREFUSED) or one that left mid-request (UND_ERR_SOCKET).
      const cause = error?.cause?.code ?? error?.cause?.message;
      return { status: 0, json: null, text: `${error?.message ?? error}${cause ? ` (${cause})` : ''}`, retryAfter: null };
    }
  }

  /**
   * devnet.sh without blocking: the watches of the nodes that stay up keep
   * reading while another node stops, starts or restarts. `signal` stops it
   * (a run that is being interrupted cancels a node's start).
   */
  function devnetSh(args, env = {}, timeoutMs = 300_000, { signal } = {}) {
    // addnode gets the API port given to the node, and none it merely inherits from this process.
    const port = args[0] === 'addnode' ? { DEVNET_ADDNODE_API_PORT: String(givenPorts.get(Number(args[1])) ?? '') } : {};
    return new Promise(resolve => {
      const child = spawn('bash', [script, ...args], {
        cwd: repoRoot, env: { ...process.env, DEVNET_DIR: dir, ...port, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', chunk => { output += chunk; });
      child.stderr.on('data', chunk => { output += chunk; });
      const stop = () => child.kill('SIGTERM');
      const timer = setTimeout(stop, timeoutMs);
      if (signal?.aborted) stop();
      else signal?.addEventListener('abort', stop, { once: true });
      child.on('error', error => { output += String(error?.message ?? error); });
      child.on('close', status => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', stop);
        resolve({ status, output: output.trim() });
      });
    });
  }
  /** The same, for the cleanup, which must also work from a signal handler. */
  function devnetShSync(args, timeoutMs = 120_000) {
    const result = spawnSync('bash', [script, ...args], {
      cwd: repoRoot, encoding: 'utf8', timeout: timeoutMs, env: { ...process.env, DEVNET_DIR: dir },
    });
    return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() };
  }

  /** The numbers of the devnet's node folders. */
  const nodeNumbers = () => readdirSync(dir).map(entry => /^node(\d+)$/.exec(entry)?.[1]).filter(Boolean).map(Number);
  const multiaddrOf = node => {
    try { return readFileSync(join(nodeDir(node), 'multiaddr'), 'utf8').trim(); } catch { return ''; }
  };

  const logFile = node => join(nodeDir(node), 'daemon.log');
  const logSize = node => { try { return statSync(logFile(node)).size; } catch { return 0; } };
  function logSince(node, offset) {
    try {
      const text = readFileSync(logFile(node));
      return text.subarray(text.length >= offset ? offset : 0).toString('utf8');
    } catch { return ''; }
  }

  /**
   * Whether something listens on the port: a connection to it succeeds.
   * Synchronous, because the cleanup also runs from a signal handler.
   */
  function listening(port) {
    const probe = spawnSync(process.execPath, ['-e', `const s = require('net').connect(${Number(port)}, '127.0.0.1');
      s.on('connect', () => process.exit(0)); s.on('error', () => process.exit(1)); setTimeout(() => process.exit(1), 1000);`], { timeout: 5000 });
    return probe.status === 0;
  }
  const nodePorts = node => [apiPort(node), libp2pPortBase + numberOf(node) - 1];
  /**
   * Gives a node, for its addnode, the first of the ten ports from
   * apiPortBase + 100 on that is free and no other node was given; null when
   * there is none.
   */
  function giveSpareApiPort(node) {
    const given = new Set(givenPorts.values());
    for (let port = apiPortBase + 100; port < apiPortBase + 110; port++) {
      if (given.has(port) || listening(port)) continue;
      givenPorts.set(numberOf(node), port);
      return port;
    }
    return null;
  }

  return {
    dir, adminToken: token, api, devnetSh, devnetShSync, nodeDir, nodeConfig, nodeNumbers, multiaddrOf,
    logFile, logSize, logSince, listening, nodePorts, giveSpareApiPort,
  };
}
