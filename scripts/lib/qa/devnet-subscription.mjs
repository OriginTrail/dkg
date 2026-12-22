// SPDX-License-Identifier: Apache-2.0
import { decodeCaptureFrame } from './capture-frame.mjs';
import { captureRetryAfter, retryAfterMs } from './authority-retry.mjs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const legacyReleases = new Map([
  ['10.2.1', 'f36eba97989b55219a60ed1b510e6c324b56aa7b'],
  ['10.2.2', '53646b80c47a1041b10b8b773c196bc48146b62e'],
]);
const noAgent = 'This node has no agent authorized to read this project. Ask the curator to invite an agent first.';
const notInvited = /^Your agent \(0x[0-9a-fA-F]{40}\) is not authorized to read this project\. Ask the curator to invite you first\.$/;
const exhausted = message => Object.assign(new Error(message), { exitCode: 2 });

const capture = fileURLToPath(new URL('../../devnet-observation-helpers.sh', import.meta.url));

export function curlRequest(node, token) {
  return async ({ path, timeout, body }) => {
    const args = ['-H', '@-', '--globoff'];
    if (body) args.push('-H', 'Content-Type: application/json', '--data', JSON.stringify(body));
    const dir = await mkdtemp(join(tmpdir(), 'dkg-subscribe-'));
    const headers = join(dir, 'response');
    try {
      const env = { ...process.env, DKG_OBSERVATION_MAXTIME: String(timeout), DEVNET_CAPTURE_HEADERS: headers };
      delete env.TOKEN;
      const frame = await new Promise((resolve, reject) => {
        const child = execFile('bash', ['-ec', 'source "$1"; shift; devnet_capture "$@"',
          'capture', capture, ...args, '--', node + path], { env }, (error, stdout) => error ? reject(error) : resolve(stdout));
        child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
        child.stdin.end('Authorization: Bearer ' + token + '\n');
      });
      const parsed = decodeCaptureFrame(frame);
      if (parsed.exit === null || parsed.status === null) throw new Error('Invalid devnet capture frame');
      if (!parsed.exit && parsed.status === 503) parsed.retryAfter = captureRetryAfter(await readFile(headers, 'utf8'));
      return parsed;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}

function daemonCode(data) {
  return typeof data.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(data.code) ? ' ' + data.code : '';
}

function decode(reply) {
  const data = JSON.parse(reply.text);
  if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error('Invalid daemon response');
  return data;
}

export function subscriptionFlow({ graph, request, now = () => performance.now() / 1000,
  sleep = seconds => wait(seconds * 1000), subscribeTimeout = 150, statusTimeout = 30 }) {
  function remaining(deadline, max, catchup = false) {
    const seconds = Math.floor((deadline - now()) * 1000) / 1000;
    if (seconds < 0.001) {
      if (catchup) throw new Error('Timed out waiting for catch-up denial');
      throw exhausted('Timed out waiting for subscription refusal');
    }
    return Math.min(seconds, max);
  }

  async function subscribe(deadline = Infinity) {
    const reply = await request({ path: '/api/context-graph/subscribe', timeout: remaining(deadline, subscribeTimeout),
      body: { contextGraphId: graph } });
    if (reply.exit) throw new Error('Subscription transport failed');
    const data = decode(reply);
    if (reply.status === 200 && data.subscribed === graph && data.code == null && !('error' in data)) {
      const job = data.catchup?.jobId;
      if (job != null && (typeof job !== 'string' || !job || /\s/.test(job))) throw new Error('Invalid catch-up job ID');
      return { kind: 'subscribed', job };
    }
    if (reply.status === 403 && data.code === 'CONTEXT_GRAPH_READ_DENIED' && !('subscribed' in data)) {
      return { kind: 'denied' };
    }
    if (reply.status === 503 && data.code === 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE' && !('subscribed' in data)) {
      return { kind: 'pending', retrySeconds: (retryAfterMs(reply.retryAfter) ?? 0) / 1000 };
    }
    if (reply.status === 403 && Object.keys(data).length === 1 && typeof data.error === 'string'
      && (data.error === noAgent || notInvited.test(data.error))) {
      const build = await request({ path: '/api/status', timeout: remaining(deadline, statusTimeout) });
      if (!build.exit && build.status === 200) {
        const version = decode(build);
        if (legacyReleases.has(version.version) && version.commit === legacyReleases.get(version.version)) return { kind: 'denied' };
      }
    }
    throw new Error('Unexpected subscription response (HTTP ' + reply.status + ')' + daemonCode(data));
  }

  const targetFor = job => job ? { kind: 'pinned', job } : { kind: 'graph' };

  async function poll(target, timeout) {
    const job = target.kind === 'pinned' ? target.job : undefined;
    const query = new URLSearchParams({ contextGraphId: graph });
    if (job) query.set('jobId', job);
    const reply = await request({ path: '/api/sync/catchup-status?' + query, timeout });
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
    if (target.kind === 'graph' && reply.status === 404 && (data.code === 'CATCHUP_GRAPH_JOB_NOT_FOUND'
      || (Object.keys(data).length === 1 && data.error === 'No catch-up job found'))) {
      return { kind: 'transient', observation: 'graph catch-up not yet visible' };
    }
    if (job && reply.status === 404 && (data.code === 'CATCHUP_JOB_NOT_FOUND'
      || (Object.keys(data).length === 1 && data.error === 'Catch-up job "' + job + '" not found'))) {
      return { kind: 'missing', observation: 'job ' + job + ' missing' };
    }
    if (reply.status !== 200) throw new Error('Catch-up poll failed (HTTP ' + reply.status + ')' + daemonCode(data));
    if (data.contextGraphId !== graph || (job && data.jobId !== job)) {
      throw new Error('Catch-up did not match the requested graph and job');
    }
    const status = Object.hasOwn(data, 'jobStatus') ? data.jobStatus : data.status;
    const kind = ['queued', 'running'].includes(status) ? 'active'
      : ['failed', 'deferred', 'unreachable'].includes(status) ? 'interrupted'
      : ['done', 'denied', 'partial'].includes(status) ? status : 'unexpected';
    const { dataSynced, sharedMemorySynced } = data.result ?? {};
    return { kind, status, data, dataSynced, sharedMemorySynced, observation: 'job ' + (data.jobId ?? job) + ' ' + status };
  }

  const checkDenied = (job, timeout, interval) => pollDenied(job, now() + timeout, interval);

  async function pollDenied(job, deadline, interval) {
    const target = targetFor(job);
    for (;;) {
      const { kind, status, dataSynced, sharedMemorySynced } = await poll(target, remaining(deadline, statusTimeout, true));
      if (now() > deadline) throw new Error('Timed out waiting for catch-up denial');
      if (kind === 'missing') throw new Error('Refusal catch-up job disappeared');
      const counts = [dataSynced, sharedMemorySynced];
      if (kind === 'transient' || (kind === 'active' && counts.every(n => n == null || n === 0))) {
        await sleep(remaining(deadline, interval, true));
        continue;
      }
      if (counts.every(n => n === 0)) {
        if (kind === 'denied') return 'denied';
        if (kind === 'interrupted') return 'retry-subscription';
      }
      throw new Error('Catch-up ' + status + ' (dataSynced=' + dataSynced + ', sharedMemorySynced=' + sharedMemorySynced + ')');
    }
  }

  async function admit(attempts = 30) {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const result = await subscribe();
      if (result.kind === 'subscribed') return result.job;
      if (result.kind !== 'pending') throw new Error('Expected subscribed, observed ' + result.kind);
      if (attempt < attempts) await sleep(5);
    }
    throw exhausted('Subscription retries exhausted after ' + attempts + ' attempts (authority unavailable)');
  }

  async function expectRefusal({ timeoutSeconds = 150, intervalSeconds = 1.5 } = {}) {
    const deadline = now() + timeoutSeconds;
    let reason;
    for (let attempt = 1; attempt <= 30; attempt++) {
      const started = now();
      const result = await subscribe(deadline);
      if (now() > deadline) throw exhausted('Timed out waiting for subscription refusal');
      if (result.kind === 'denied') return;
      let delay = 5;
      if (result.kind === 'pending') {
        // Keep probes five seconds apart and respect Retry-After from receipt of the answer.
        delay = Math.max(result.retrySeconds, started + 5 - now());
        if (result.retrySeconds >= deadline - now()) throw exhausted('Timed out waiting for subscription refusal');
        reason = 'authority unavailable';
      } else {
        if (!result.job) throw new Error('Expected denial or catch-up job');
        if (await pollDenied(result.job, deadline, intervalSeconds) === 'denied') return;
        reason = 'catch-up deferred, failed or unreachable';
      }
      if (attempt < 30 && delay > 0) await sleep(remaining(deadline, delay));
    }
    throw exhausted('Subscription retries exhausted after 30 attempts (' + reason + ')');
  }

  async function approvedCatchup({ polls = 90, intervalSeconds = 3 } = {}) {
    let target = targetFor(await admit());
    let replacements = 0;
    let last;
    for (let attempt = 1; attempt <= polls; attempt++) {
      const result = await poll(target, statusTimeout);
      last = result.observation;
      if (result.kind === 'done') return { ...result.data, status: result.status };
      if (['missing', 'partial', 'interrupted'].includes(result.kind)) {
        if (replacements >= 3) throw new Error('Approved catch-up kept failing after ' + last);
        const next = await subscribe();
        if (next.kind === 'subscribed' && (next.job || target.kind === 'graph')) {
          target = targetFor(next.job);
          replacements++;
        } else if (next.kind !== 'pending') throw new Error('Expected a replacement job');
      } else if (!['transient', 'active'].includes(result.kind)) {
        throw new Error('Unexpected approved catch-up status ' + result.status);
      }
      if (attempt < polls) await sleep(intervalSeconds);
    }
    throw new Error('Approved catch-up did not finish within ' + polls + ' polls. Last observation was ' + last);
  }
  return { subscribe, checkDenied, admit, expectRefusal, approvedCatchup };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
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
    const flow = subscriptionFlow({ graph, request: curlRequest(node, process.env.TOKEN), subscribeTimeout, statusTimeout });
    const intervalSeconds = +interval;
    if (mode === 'approved') console.log(JSON.stringify(await flow.approvedCatchup({ polls: +limit, intervalSeconds })));
    else if (mode === 'refusal') await flow.expectRefusal({ timeoutSeconds: +limit, intervalSeconds });
    else throw new Error('Unknown subscription mode');
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.exitCode ?? 1;
  }
}
