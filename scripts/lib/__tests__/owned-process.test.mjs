import assert from 'node:assert/strict';
import test from 'node:test';
import { running } from './fixture-process-state.mjs';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { ownProcess, spawnProcessGroup, ShutdownError } from '../../testing/owned-process.mjs';

function child(code) {
  return spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
}

test('typed process consumers can supply termination and readiness cancellation', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-process-types-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.symlinkSync(path.resolve(import.meta.dirname, '../../../node_modules'), path.join(root, 'node_modules'), 'junction');
  const consumer = path.join(root, 'consumer.mts');
  const module = path.resolve(import.meta.dirname, '../../testing/owned-process.mjs').replaceAll('\\', '/');
  fs.writeFileSync(consumer, `import type { ChildProcess } from 'node:child_process';
import { ownProcess } from ${JSON.stringify(module)};
declare const child: ChildProcess;
const controller = new AbortController();
const owner = ownProcess(child, { kill: signal => { const typed: NodeJS.Signals = signal; child.kill(typed); } });
const ready: Promise<number> = owner.ready(({ signal }) => signal.aborted ? undefined : 1, { signal: controller.signal });
void ready;
`);
  const program = ts.createProgram([consumer], { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ES2022, noEmit: true, strict: true, skipLibCheck: false });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  assert.equal(diagnostics.length, 0, ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCanonicalFileName: file => file, getCurrentDirectory: () => root, getNewLine: () => '\n',
  }));
});

test('spawn errors and early closes retain diagnostics and prevent readiness', async () => {
  const missing = ownProcess(spawn('/definitely-not-a-dkg-test-executable', [], { stdio: ['ignore', 'pipe', 'pipe'] }));
  await assert.rejects(missing.ready(() => undefined, { timeoutMs: 2000 }), /ENOENT/);
  await missing.closed;
  const failed = ownProcess(child("process.stdout.write('partial Hub'); process.stderr.write('late failure'); process.exitCode = 7;"), { label: 'fixture' });
  await assert.rejects(failed.ready(() => undefined, { timeoutMs: 2000 }), /code 7[\s\S]*late failure[\s\S]*partial Hub/);
  await assert.rejects(failed.waitForExit(), /code 7/);
});

test('successful readiness returns a live child and idempotent teardown waits for close', async (t) => {
  const live = ownProcess(child("console.log('READY'); setInterval(() => {}, 1000);"));
  t.after(() => live.stop());
  assert.equal(await live.ready(({ stdout }) => stdout().includes('READY') ? 42 : undefined, { timeoutMs: 2000 }), 42);
  assert.equal(live.child.exitCode, null);
  const first = live.stop();
  assert.equal(first, live.stop());
  await first;
  const result = await live.closed;
  assert.ok(result.signal || result.code !== null);
});

test('readiness timeout aborts probes, escalates SIGTERM and awaits the owned close', async (t) => {
  const live = ownProcess(child("process.on('SIGTERM', () => {}); console.log('READY'); setInterval(() => {}, 1000);"), { label: 'unready fixture', graceMs: 30 });
  t.after(() => live.stop());
  await live.ready(({ stdout }) => stdout().includes('READY') ? true : undefined, { timeoutMs: 2000 });
  let signal;
  await assert.rejects(live.ready((context) => { signal = context.signal; return undefined; }, { timeoutMs: 40 }), /timed out[\s\S]*READY/);
  assert.equal(signal.aborted, true);
  const result = await live.closed;
  assert.equal(result.signal, process.platform === 'win32' ? 'SIGTERM' : 'SIGKILL');
});

test('completion accepts only a zero exit and readiness errors also close the child', async (t) => {
  const done = ownProcess(child("console.log('finished');"));
  assert.match((await done.waitForExit(2000)).stdout, /finished/);
  const live = ownProcess(child('setInterval(() => {}, 1000);'));
  t.after(() => live.stop());
  await assert.rejects(live.ready(() => { throw new Error('invalid manifest'); }), /invalid manifest/);
  await live.closed;
});

test('external cancellation aborts a pending readiness probe and awaits teardown', async t => {
  const live = ownProcess(child("console.log('READY'); setInterval(() => {}, 1000);"));
  t.after(() => live.stop());
  await live.ready(({ stdout }) => stdout().includes('READY') ? true : undefined, { timeoutMs: 2000 });
  const controller = new AbortController();
  let probeSignal;
  const ready = live.ready(({ signal }) => {
    probeSignal = signal;
    controller.abort(new Error('cancelled fixture'));
    return new Promise(() => {});
  }, { signal: controller.signal, timeoutMs: 2000 });
  await assert.rejects(ready, /cancelled fixture/);
  assert.equal(probeSignal.aborted, true);
  assert.ok((await live.closed).signal);
});

test('custom termination target preserves graceful stop and escalation policy', async t => {
  const spawned = child("process.on('SIGTERM', () => {}); console.log('READY'); setInterval(() => {}, 1000);");
  const signals = [];
  const live = ownProcess(spawned, { graceMs: 30, kill: signal => { signals.push(signal); spawned.kill(signal); } });
  t.after(() => live.stop());
  await live.ready(({ stdout }) => stdout().includes('READY') ? true : undefined, { timeoutMs: 2000 });
  await live.stop();
  assert.deepEqual(signals, process.platform === 'win32' ? ['SIGTERM'] : ['SIGTERM', 'SIGKILL']);
  assert.equal((await live.closed).signal, process.platform === 'win32' ? 'SIGTERM' : 'SIGKILL');
});

test('cancellation surfaces failed shutdown without waiting for the command timeout', { timeout: 3000 }, async t => {
  const proc = child('setInterval(() => {}, 1000)');
  t.after(() => proc.kill('SIGKILL'));
  const owner = ownProcess(proc, { graceMs: 5, killTimeoutMs: 10, kill() {} });
  const controller = new AbortController();
  const completion = owner.waitForExit(20_000, controller.signal);
  controller.abort();
  await assert.rejects(completion, ShutdownError);
  proc.kill('SIGKILL');
  await assert.rejects(owner.closed, ShutdownError);
});

for (const action of ['stop', 'ready', 'waitForExit']) {
  test(action + ' classifies a throwing termination callback as failed shutdown', async t => {
    const proc = child('setInterval(() => {}, 1000)');
    t.after(() => proc.kill('SIGKILL'));
    const failure = new Error('termination refused');
    const owner = ownProcess(proc, { kill() { throw failure; } });
    const signal = AbortSignal.abort();
    const task = action === 'ready' ? owner.ready(() => {}, { signal })
      : action === 'stop' ? owner.stop() : owner.waitForExit(2000, signal);
    const observed = owner.closed.catch(error => error);
    await assert.rejects(task, err => err instanceof ShutdownError && err.cause === failure);
    const shutdown = await observed;
    assert.equal(shutdown.cause, failure);
    await assert.rejects(owner.stop(), error => error === shutdown);
    await assert.rejects(owner.waitForExit(1000), error => error === shutdown);
    proc.kill('SIGKILL');
  });
}

test('a process group kill error on exit reaches waitForExit and stop', async t => {
  const cause = new Error('cannot stop descendants');
  const owner = spawnProcessGroup(process.execPath, ['-e', 'process.exit(0)'], {}, { kill: () => { throw cause; } });
  const release = t.mock.method(owner.child, 'unref');
  const error = await owner.closed.catch(error => error);
  assert.ok(error instanceof ShutdownError);
  assert.equal(error.cause, cause);
  for (const observed of [owner.waitForExit(3000), owner.stop(), owner.ready(async () => undefined), owner.stop()]) {
    await assert.rejects(observed, reason => reason === error);
  }
  assert.equal(release.mock.callCount(), 1);
});

test('a direct owner can stop a worker holding stdout after the launcher exits',
  { skip: process.platform === 'win32', timeout: 6000 }, async t => {
    const launcher = spawn(process.execPath, ['-e', `
      const worker = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{},15000)'],
        { stdio: ['ignore', 'inherit', 'inherit'] });
      console.log(worker.pid);
      worker.unref();
    `], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const signals = [];
    const kill = signal => {
      try { process.kill(-launcher.pid, signal); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    };
    t.after(() => kill('SIGKILL'));
    const owner = ownProcess(launcher, { signalAfterExit: true, kill(signal) { signals.push(signal); kill(signal); } });
    await new Promise(resolve => launcher.once('exit', resolve));
    await owner.stop();
    const pid = Number(owner.stdout.trim());
    assert.ok(Number.isSafeInteger(pid) && pid > 1);
    assert.deepEqual(signals, ['SIGTERM']);
    for (let i = 0; i < 100 && running(pid); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(running(pid), false);
  });

test('leader exit reaps a descendant holding output open', { skip: process.platform === 'win32', timeout: 5000 }, async () => {
  const cmd = `require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], {
    stdio: ['ignore', 'inherit', 'inherit'],
  }).unref()`;
  const owner = spawnProcessGroup(process.execPath, ['-e', cmd], { stdio: ['ignore', 'pipe', 'pipe'] });
  await owner.waitForExit(3000);
  assert.equal((await owner.closed).code, 0);
});

for (const ipc of [false, true]) test('failed teardown releases pipes' + (ipc ? ' and IPC' : ''), { skip: process.platform === 'win32' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-timeout-'));
  const pidFile = path.join(root, 'pid');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const module = new URL('../../testing/owned-process.mjs', import.meta.url).href;
  const runner = `
    import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    import { ownProcess, ShutdownError } from ${JSON.stringify(module)};
    const worker = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 15000)'], {
      stdio: ${JSON.stringify(['ignore', 'pipe', 'pipe', ...(ipc ? ['ipc'] : [])])},
    });
    if (${ipc}) worker.on('message', () => {});
    writeFileSync(${JSON.stringify(pidFile)}, String(worker.pid));
    const owner = ownProcess(worker, { graceMs: 10, killTimeoutMs: 30, kill() {} });
    try { await owner.stop(); }
    catch (err) { if (!(err instanceof ShutdownError)) throw err; process.exitCode = 42; }
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', runner], { timeout: 4000, killSignal: 'SIGKILL' });
  try {
    assert.ifError(result.error);
    assert.equal(result.status, 42, String(result.stderr));
  } finally {
    if (fs.existsSync(pidFile)) terminateFixture(Number(fs.readFileSync(pidFile, 'utf8')));
  }
});

function terminateFixture(pid) {
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  try { process.kill(pid, 'SIGKILL'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}

test('a detached package launcher reaps a worker with output redirected to a log',
  { skip: process.platform === 'win32', timeout: 7000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-log-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const log = path.join(root, 'certify.log');
    const fd = fs.openSync(log, 'w');
    const launch = `
      const worker = require('node:child_process').spawn(process.execPath, ['-e','setTimeout(()=>{},15000)'],
        { stdio: ['ignore','inherit','inherit'] });
      console.log(worker.pid);
      worker.unref();
    `;
    const owner = spawnProcessGroup(process.execPath, ['-e', launch], { stdio: ['ignore', fd, fd] });
    fs.closeSync(fd);
    await owner.waitForExit(3000);
    const pid = Number(fs.readFileSync(log, 'utf8').trim());
    assert.ok(Number.isSafeInteger(pid) && pid > 1);
    try {
      await owner.stop();
      for (let i = 0; i < 100; i++) {
        if (!running(pid)) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.fail('package worker still running after owner.stop()');
    } finally { if (running(pid)) terminateFixture(pid); }
  });
