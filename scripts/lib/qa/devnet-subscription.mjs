// SPDX-License-Identifier: Apache-2.0
import { execFile } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const legacyRelease = '53646b80c47a1041b10b8b773c196bc48146b62e';
const noAgent = 'This node has no agent authorized to read this project. Ask the curator to invite an agent first.';
const notInvited = /^Your agent \(0x[0-9a-fA-F]{40}\) is not authorized to read this project\. Ask the curator to invite you first\.$/;
const exhausted = message => Object.assign(new Error(message), { exitCode: 2 });

/** Keep curl's transport status independent from any partially received HTTP body. */
export function curlRequest(node, token) {
  return ({ path, timeout, body }) => new Promise((resolve, reject) => {
    const args = ['-sS', '--connect-timeout', '5', '--max-time', String(timeout),
      '-H', '@-', '-w', '\n%{http_code}', '--globoff'];
    if (body) args.push('-H', 'Content-Type: application/json', '--data', JSON.stringify(body));
    const child = execFile('curl', [...args, '--', node + path], (error, stdout) => {
      if (error && typeof error.code !== 'number') return reject(error);
      const end = stdout.lastIndexOf('\n');
      resolve({ exit: error?.code ?? 0, status: Number(stdout.slice(end + 1)), text: stdout.slice(0, end) });
    });
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') reject(error); });
    child.stdin.end('Authorization: Bearer ' + token + '\n');
  });
}

function decode(reply) {
  const data = JSON.parse(reply.text);
  if (!data || Array.isArray(data) || typeof data !== 'object') throw new Error('Invalid daemon response');
  return data;
}

export function subscriptionFlow({ graph, request, now = () => performance.now() / 1000,
  sleep = seconds => wait(seconds * 1000), subscribeTimeout = 150, statusTimeout = 30 }) {
  async function subscribe() {
    const reply = await request({ path: '/api/context-graph/subscribe', timeout: subscribeTimeout,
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
      return { kind: 'pending' };
    }
    if (reply.status === 403 && Object.keys(data).length === 1 && typeof data.error === 'string'
      && (data.error === noAgent || notInvited.test(data.error))) {
      const build = await request({ path: '/api/status', timeout: statusTimeout });
      if (!build.exit && build.status === 200) {
        const version = decode(build);
        if (version.version === '10.2.2' && version.commit === legacyRelease) return { kind: 'denied' };
      }
    }
    throw new Error('Unexpected subscription response (HTTP ' + reply.status + ')');
  }

  async function poll(job, timeout) {
    const query = new URLSearchParams({ contextGraphId: graph });
    if (job) query.set('jobId', job);
    const reply = await request({ path: '/api/sync/catchup-status?' + query, timeout });
    if ([6, 7, 18, 28, 52, 55, 56].includes(reply.exit)
      || (!reply.exit && [408, 429, 502, 503, 504].includes(reply.status))) {
      return { kind: 'transient', observation: reply.exit ? 'curl exit ' + reply.exit : 'HTTP ' + reply.status };
    }
    if (reply.exit) throw new Error('Catch-up transport failed');
    const data = decode(reply);
    if (job && reply.status === 404 && (data.code === 'CATCHUP_JOB_NOT_FOUND'
      || (Object.keys(data).length === 1 && data.error === 'Catch-up job "' + job + '" not found'))) {
      return { kind: 'missing', observation: 'job ' + job + ' missing' };
    }
    if (reply.status !== 200) throw new Error('Catch-up poll failed (HTTP ' + reply.status + ')');
    if (data.contextGraphId !== graph || (job && data.jobId !== job)) {
      throw new Error('Catch-up did not match the requested graph and job');
    }
    const status = Object.hasOwn(data, 'jobStatus') ? data.jobStatus : data.status;
    return { kind: 'status', status, data, observation: 'job ' + (data.jobId ?? job) + ' ' + status };
  }

  function refusalStatus(result) {
    if (result.kind === 'transient') return 'waiting';
    if (result.kind === 'missing') throw new Error('Refusal catch-up job disappeared');
    const { data, status } = result;
    const { dataSynced, sharedMemorySynced } = data.result ?? {};
    const counts = [dataSynced, sharedMemorySynced];
    if (['denied', 'deferred', 'unreachable', 'failed'].includes(status) && counts.every(n => n === 0)) {
      return status;
    }
    if (['queued', 'running'].includes(status) && counts.every(n => n == null || n === 0)) return 'waiting';
    throw new Error('Catch-up ' + status + ' (dataSynced=' + dataSynced + ', sharedMemorySynced=' + sharedMemorySynced + ')');
  }

  async function checkDenied(job, timeout, interval) {
    const deadline = now() + timeout;
    for (;;) {
      const remaining = deadline - now();
      if (remaining <= 0.001) break;
      const status = refusalStatus(await poll(job, Math.floor(remaining * 1000) / 1000));
      if (status !== 'waiting') return status === 'denied';
      const pause = Math.min(interval, deadline - now());
      if (pause < 0) break;
      await sleep(pause);
    }
    throw new Error('Timed out waiting for catch-up denial');
  }

  async function expectRefusal(timeout = 90, interval = 1.5) {
    let reason;
    for (let attempt = 1; attempt <= 30; attempt++) {
      const result = await subscribe();
      if (result.kind === 'denied') return;
      if (result.kind === 'pending') reason = 'authority unavailable';
      else {
        if (!result.job) throw new Error('Expected denial or catch-up job');
        if (await checkDenied(result.job, timeout, interval)) return;
        reason = 'catch-up deferred, failed or unreachable';
      }
      if (attempt < 30) await sleep(5);
    }
    throw exhausted('Subscription retries exhausted after 30 attempts (' + reason + ')');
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

  async function approvedCatchup(polls = 90, interval = 3) {
    let job = await admit();
    let replacements = 0;
    let last;
    for (let attempt = 1; attempt <= polls; attempt++) {
      const result = await poll(job, statusTimeout);
      last = result.observation;
      if (result.kind === 'status' && result.status === 'done') return { ...result.data, status: result.status };
      if (result.kind === 'missing' || ['partial', 'failed', 'deferred', 'unreachable'].includes(result.status)) {
        if (++replacements > 3) throw new Error('Approved catch-up kept failing after ' + last);
        const next = await subscribe();
        if (next.kind === 'subscribed' && next.job) job = next.job;
        else if (next.kind !== 'pending') throw new Error('Expected a replacement job');
      } else if (result.kind === 'status' && !['queued', 'running'].includes(result.status)) {
        throw new Error('Unexpected approved catch-up status ' + result.status);
      }
      if (attempt < polls) await sleep(interval);
    }
    throw new Error('Approved catch-up did not finish within ' + polls + ' polls. Last observation was ' + last);
  }
  return { subscribe, checkDenied, admit, expectRefusal, approvedCatchup };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , mode, node, graph, limit, interval] = process.argv;
  try {
    if (!Number.isSafeInteger(+limit) || +limit < 1 || !Number.isFinite(+interval) || +interval < 0) {
      throw new Error('Invalid subscription poll budget');
    }
    const flow = subscriptionFlow({ graph, request: curlRequest(node, process.env.TOKEN),
      subscribeTimeout: process.env.DKG_SUBSCRIBE_MAXTIME || 150, statusTimeout: process.env.DKG_OBSERVATION_MAXTIME || 30 });
    if (mode === 'approved') console.log(JSON.stringify(await flow.approvedCatchup(+limit, +interval)));
    else if (mode === 'refusal') await flow.expectRefusal(+limit, +interval);
    else throw new Error('Unknown subscription mode');
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.exitCode ?? 1;
  }
}
