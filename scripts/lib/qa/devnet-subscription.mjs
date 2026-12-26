// SPDX-License-Identifier: Apache-2.0
import { captureRetryAfter } from './capture-frame.mjs';
import { AUTHORITY_RETRY_MAX_DELAY_MS, retryAfterMs } from './authority-retry.mjs';
import { realpathSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

import { graphJobMissingCode, graphJobEvictedCode, pinnedJobMissingCode } from '../../../packages/cli/scripts/catchup-status-wire.mjs';
import { legacyDenial, legacyMissing, verifiedLegacyBuilds } from './devnet-subscription-legacy.mjs';
const exhausted = message => Object.assign(new Error(message), { exitCode: 2 });

export function curlRequest(node, token) {
  return async ({ path, timeout, body, readRetryAfter = false }) => {
    const dir = await mkdtemp(join(tmpdir(), 'dkg-subscribe-'));
    try {
      const output = join(dir, 'body');
      const headers = join(dir, 'headers');
      const args = ['-sS', '--max-time', String(timeout), '--connect-timeout', '5',
        '-H', '@-', '--globoff'];
      if (readRetryAfter) args.push('-D', headers);
      args.push('-o', output, '-w', '%{http_code}');
      if (body) args.push('-H', 'Content-Type: application/json', '--data', JSON.stringify(body));
      const env = { ...process.env };
      delete env.TOKEN;
      const { exit, status } = await new Promise((resolve, reject) => {
        const child = execFile('curl', [...args, '--', node + path], { env }, (error, stdout) => {
          if (error && !Number.isInteger(error.code)) return reject(error);
          if (!/^[0-9]{3}$/.test(stdout)) return reject(new Error('Invalid curl HTTP status'));
          resolve({ exit: error?.code ?? 0, status: Number(stdout) });
        });
        child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
        child.stdin.end('Authorization: Bearer ' + token + '\n');
      });
      const text = await readFile(output, 'utf8').catch(error => {
        if (exit && error.code === 'ENOENT') return '';
        throw error;
      });
      const reply = { exit, status, text };
      if (!exit && readRetryAfter) reply.retryAfter = captureRetryAfter(await readFile(headers, 'utf8'));
      return reply;
    } finally { await rm(dir, { recursive: true, force: true }); }
  };
}

function daemonCode(data) {
  return typeof data.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(data.code) ? ' ' + data.code : '';
}

function decode(reply) {
  let data;
  try { data = JSON.parse(reply.text); }
  catch { throw new Error('Invalid daemon response (HTTP ' + reply.status + ')'); }
  if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error('Invalid daemon response (HTTP ' + reply.status + ')');
  return data;
}

export function subscriptionFlow({ graph, request, legacyBuilds, now = () => performance.now() / 1000,
  sleep = seconds => wait(seconds * 1000), subscribeTimeout = 150, statusTimeout = 30 }) {
  function refusalBudget(seconds) {
    const end = now() + seconds;
    function phase(expired) {
      function cap(limit) {
        const available = Math.floor((end - now()) * 1000) / 1000;
        if (available < 0.001) throw expired();
        return Math.min(limit, available);
      }
      return {
        async send(options) {
          const reply = await request({ ...options, timeout: cap(options.timeout) });
          if (now() > end) throw expired();
          return reply;
        },
        wait: seconds => sleep(cap(seconds)),
        requireTimeAfter(delay) {
          if (now() + delay >= end) throw expired();
        },
      };
    }
    return {
      subscription: phase(() => exhausted('Timed out waiting for subscription refusal')),
      catchup: phase(() => new Error('Timed out waiting for catch-up denial')),
    };
  }

  async function subscribe({ send = request } = {}) {
    const reply = await send({ path: '/api/context-graph/subscribe', timeout: subscribeTimeout,
      readRetryAfter: true, body: { contextGraphId: graph } });
    if (reply.exit) throw new Error('Subscription transport failed');
    const data = decode(reply);
    if (reply.status === 200 && data.subscribed === graph && data.code == null && !('error' in data)) {
      const job = data.catchup?.jobId;
      if (job !== undefined && (typeof job !== 'string' || !job || /\s/.test(job))) throw new Error('Invalid catch-up job ID');
      return { kind: 'subscribed', job };
    }
    if (reply.status === 403 && data.code === 'CONTEXT_GRAPH_READ_DENIED' && !('subscribed' in data)) {
      return { kind: 'denied' };
    }
    if (reply.status === 503 && data.code === 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE' && !('subscribed' in data)) {
      return { kind: 'pending', retryAt: now() + (retryAfterMs(reply.retryAfter) ?? 0) / 1000 };
    }
    if (reply.status === 403 && await legacyDenial(data, async () => {
      const build = await send({ path: '/api/status', timeout: statusTimeout });
      return !build.exit && build.status === 200 ? decode(build) : null;
    }, legacyBuilds)) return { kind: 'denied' };
    throw new Error('Unexpected subscription response (HTTP ' + reply.status + ')' + daemonCode(data));
  }

  /**
   * @typedef {{kind: 'transient', observation: string}
   *   | {kind: 'missing', observation: string}
   *   | {kind: 'active' | 'interrupted' | 'partial' | 'done' | 'denied' | 'unknown',
   *     observation: string, status: string, data: object, counts: [number?, number?]}} CatchupObservation
   */
  const targetFor = job => job ? { kind: 'pinned', job } : { kind: 'graph' };

  /** @returns {Promise<CatchupObservation>} */
  async function poll(target, send = request) {
    const job = target.kind === 'pinned' ? target.job : undefined;
    const query = new URLSearchParams({ contextGraphId: graph });
    if (job) query.set('jobId', job);
    const reply = await send({ path: '/api/sync/catchup-status?' + query, timeout: statusTimeout });
    if ([6, 7, 18, 28, 52, 55, 56].includes(reply.exit)
      || (!reply.exit && [408, 429, 502, 503, 504].includes(reply.status))) {
      let diagnostic = '';
      if (!reply.exit) {
        try { diagnostic = daemonCode(decode(reply)); } catch { /* Proxy failures may have no JSON. */ }
      }
      return { kind: 'transient', observation: reply.exit ? 'curl exit ' + reply.exit : 'HTTP ' + reply.status + diagnostic };
    }
    if (reply.exit) throw new Error('Catch-up transport failed');
    const data = decode(reply);
    if (target.kind === 'graph' && reply.status === 404 && (data.code === graphJobMissingCode
      || data.code === graphJobEvictedCode || legacyMissing(data))) {
      return { kind: 'transient', observation: 'graph catch-up not yet visible' };
    }
    if (target.kind === 'pinned' && reply.status === 404 && (data.code === pinnedJobMissingCode
      || legacyMissing(data, job))) {
      return { kind: 'missing', observation: 'job ' + job + ' missing' };
    }
    if (reply.status !== 200) throw new Error('Catch-up poll failed (HTTP ' + reply.status + ')' + daemonCode(data));
    const matchesGraph = data.contextGraphId === graph || data.resolvedContextGraphId === graph;
    if (!matchesGraph || (target.kind === 'pinned' && data.jobId !== job)) {
      throw new Error('Catch-up did not match the requested graph and job');
    }
    const status = Object.hasOwn(data, 'jobStatus') ? data.jobStatus : data.status;
    const { dataSynced, sharedMemorySynced } = data.result ?? {};
    const kind = ['queued', 'running'].includes(status) ? 'active'
      : ['failed', 'deferred', 'unreachable'].includes(status) ? 'interrupted'
      : ['denied', 'done', 'partial'].includes(status) ? status : 'unknown';
    return { kind, status, data, counts: [dataSynced, sharedMemorySynced],
      observation: 'job ' + (data.jobId ?? job) + ' ' + status };
  }

  const checkDenied = (job, timeout, interval) => pollDenied(job, refusalBudget(timeout).catchup, interval);

  async function pollDenied(job, phase, interval) {
    for (;;) {
      const result = await poll(targetFor(job), phase.send);
      if (result.kind === 'missing') throw new Error('Refusal catch-up job disappeared');
      if (result.kind === 'transient') {
        await phase.wait(interval);
        continue;
      }
      const { status, counts } = result;
      const [dataSynced, sharedMemorySynced] = counts;
      if (result.kind === 'active' && counts.every(n => n == null || n === 0)) {
        await phase.wait(interval);
        continue;
      }
      if (counts.every(n => n === 0)) {
        if (result.kind === 'denied') return 'denied';
        if (result.kind === 'interrupted') return 'retry-subscription';
      }
      throw new Error('Catch-up ' + status + ' (dataSynced=' + dataSynced + ', sharedMemorySynced=' + sharedMemorySynced + ')');
    }
  }

  function approvedRetryDelay(earliest, pending) {
    const current = now();
    if ((pending.retryAt - current) * 1000 > AUTHORITY_RETRY_MAX_DELAY_MS) {
      throw exhausted('Retry-After exceeds the approved authority wait budget');
    }
    return Math.max(0, Math.max(earliest, pending.retryAt) - current);
  }

  async function pause(delay, waitFor = sleep) {
    if (delay * 1000 > 2_147_483_647) throw exhausted('Retry-After exceeds timer range');
    if (delay > 0) await waitFor(delay);
  }

  async function admit(attempts = 30) {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const result = await subscribe();
      if (result.kind === 'subscribed') return result.job;
      if (result.kind !== 'pending') throw new Error('Expected subscribed, observed ' + result.kind);
      if (attempt < attempts) await pause(approvedRetryDelay(now() + 5, result));
    }
    throw exhausted('Subscription retries exhausted after ' + attempts + ' attempts (authority unavailable)');
  }

  async function expectRefusal({ timeoutSeconds = 150, intervalSeconds = 1.5 } = {}) {
    const { subscription, catchup } = refusalBudget(timeoutSeconds);
    let reason;
    for (let attempt = 1; attempt <= 30; attempt++) {
      const started = now();
      const result = await subscribe({ send: subscription.send });
      if (result.kind === 'denied') return;
      if (result.kind === 'pending') {
        // Keep probes five seconds apart and respect Retry-After from receipt of the answer.
        if (attempt < 30) {
          const earliest = Math.max(started + 5, result.retryAt);
          const delay = Math.max(0, earliest - now());
          subscription.requireTimeAfter(delay);
          await pause(delay, subscription.wait);
        }
        reason = 'authority unavailable';
      } else {
        if (!result.job) throw new Error('Expected denial or catch-up job');
        if (await pollDenied(result.job, catchup, intervalSeconds) === 'denied') return;
        reason = 'catch-up deferred, failed or unreachable';
        if (attempt < 30) await subscription.wait(5);
      }
    }
    throw exhausted('Subscription retries exhausted after 30 attempts (' + reason + ')');
  }

  async function approvedCatchup({ polls = 90, intervalSeconds = 3 } = {}) {
    let target = targetFor(await admit());
    let replacements = 0;
    let last;
    for (let attempt = 1; attempt <= polls; attempt++) {
      const result = await poll(target);
      last = result.observation;
      if (result.kind === 'done') return { ...result.data, status: result.status };
      let pending;
      if (['missing', 'interrupted', 'partial'].includes(result.kind)) {
        if (attempt === polls) break;
        if (replacements >= 3) throw new Error('Approved catch-up kept failing after ' + last);
        const next = await subscribe();
        if (next.kind === 'subscribed' && (next.job || target.kind === 'graph')) {
          target = targetFor(next.job);
          replacements++;
        } else if (next.kind === 'pending') {
          pending = next;
        } else throw new Error('Expected a replacement job');
      } else if (!['active', 'transient'].includes(result.kind)) {
        throw new Error('Unexpected approved catch-up status ' + result.status);
      }
      if (attempt < polls) {
        await pause(pending ? approvedRetryDelay(now() + intervalSeconds, pending) : intervalSeconds);
      }
    }
    throw new Error('Approved catch-up did not finish within ' + polls + ' polls. Last observation was ' + last);
  }
  return { subscribe, checkDenied, admit, expectRefusal, approvedCatchup };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [, , mode, node, graph, budgetName, limit, intervalName, interval] = process.argv;
  try {
    if (intervalName !== '--interval-seconds' || budgetName !== (mode === 'approved' ? '--polls' : '--timeout-seconds')
      || !Number.isSafeInteger(+limit) || +limit < 1 || !Number.isFinite(+interval) || +interval < 0) {
      throw new Error('Invalid subscription poll budget');
    }
    const subscribeTimeout = process.env.DKG_SUBSCRIBE_MAXTIME ? Number(process.env.DKG_SUBSCRIBE_MAXTIME) : undefined;
    const statusTimeout = process.env.DKG_OBSERVATION_MAXTIME ? Number(process.env.DKG_OBSERVATION_MAXTIME) : undefined;
    if (![subscribeTimeout, statusTimeout].every(n => n === undefined || (Number.isFinite(n) && n >= 0.001))) {
      throw new Error('Invalid request timeout');
    }
    const legacyBuilds = verifiedLegacyBuilds(process.env.DEVNET_LEGACY_DENIAL_BUILDS);
    const flow = subscriptionFlow({ graph, request: curlRequest(node, process.env.TOKEN), subscribeTimeout, statusTimeout, legacyBuilds });
    const intervalSeconds = +interval;
    if (mode === 'approved') console.log(JSON.stringify(await flow.approvedCatchup({ polls: +limit, intervalSeconds })));
    else if (mode === 'refusal') await flow.expectRefusal({ timeoutSeconds: +limit, intervalSeconds });
    else throw new Error('Unknown subscription mode');
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.exitCode ?? 1;
  }
}
