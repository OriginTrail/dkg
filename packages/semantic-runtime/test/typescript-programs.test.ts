import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { TypeScriptCompilationFailure, TypeScriptProgramFailure, TypeScriptProgramHost } from '../src/typescript-programs.js';

const hosts = new Set<TypeScriptProgramHost>();
const host = (options = {}) => { const value = new TypeScriptProgramHost(options); hosts.add(value); return value; };
afterEach(async () => { await Promise.all([...hosts].map(value => value.stop())); hosts.clear(); });
const grant = { children: [], maxCalls: 16, maxConcurrency: 4, timeoutMs: 5000 };
const api = '@origintrail-official/dkg-graph-computer/program';

describe('stored TypeScript Program runtime', () => {
  it('runs real Wasm callbacks with bounded concurrent host calls and ordered reduction', async () => {
    const runtime = host();
    const artifact = await runtime.compile(`import { pipe, map, reduce, invoke_program } from '${api}';
      export async function run(rows: unknown[]) {
        return pipe(rows, map(row => invoke_program('urn:test:double', [row]), {concurrency: 4}),
          reduce((values, value) => [...values, value], []));
      }`);
    let active = 0, peak = 0;
    const output = await runtime.execute(artifact, '[[1,2,3,4,5,6]]', grant, async effect => {
      if (effect.kind !== 'program') throw new Error('Expected child call');
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, (7 - Number(effect.args[0])) * 5));
      active--;
      return Number(effect.args[0]) * 2;
    });
    expect(JSON.parse(output)).toEqual([2, 4, 6, 8, 10, 12]);
    expect(peak).toBe(4);
    expect(active).toBe(0);
  }, 180_000);

  it('pipes direct tools and child Programs through one bounded host channel', async () => {
    const runtime = host();
    const artifact = await runtime.compile(`import { invoke_tool, invoke_program } from '${api}';
      export async function run() {
        const rows = await invoke_tool('urn:tool:read', {sparql: 'SELECT'});
        return invoke_program('urn:program:double', [rows[0]]);
      }`);
    const calls: unknown[] = [];
    expect(await runtime.execute(artifact, '[]', grant, async effect => {
      calls.push(effect);
      return effect.kind === 'tool' ? [6] : Number(effect.args[0]) * 2;
    })).toBe('12');
    expect(calls).toEqual([
      {id: 1, kind: 'tool', tool: 'urn:tool:read', input: {sparql: 'SELECT'}},
      {id: 2, kind: 'program', program: 'urn:program:double', args: [6]},
    ]);
    let dispatched = 0;
    await expect(runtime.execute(artifact, '[]', {...grant, maxCalls: 1}, async () => { dispatched++; return [6]; }))
      .rejects.toThrow('BUDGET');
    expect(dispatched).toBe(1);
  }, 180_000);

  it('rejects imports outside the guest API during compilation', async () => {
    await expect(host().compile('import fs from "node:fs"; export function run() { return fs.readFileSync("/etc/passwd"); }'))
      .rejects.toThrow('Unsupported Program import');
  });

  it('terminates an infinite guest loop and can still execute another Program', async () => {
    const runtime = host();
    const loop = await runtime.compile('export function run() { while (true) {} }');
    await expect(runtime.execute(loop, '[]', { ...grant, timeoutMs: 200 }, async () => null)).rejects.toThrow('TIMEOUT');
    const good = await runtime.compile('export function run(value) { return value; }');
    expect(await runtime.execute(good, '[42]', grant, async () => null)).toBe('42');
  }, 180_000);

  it('enforces the host concurrency budget independently of the helper', async () => {
    const runtime = host();
    const artifact = await runtime.compile(`import { invoke_program } from '${api}';
      export async function run() { return Promise.all([1,2,3].map(n => invoke_program('urn:test', [n]))); }`);
    let dispatched = 0;
    await expect(runtime.execute(artifact, '[]', { ...grant, maxConcurrency: 2 }, async () => { dispatched++; return 1; }))
      .rejects.toThrow('BUDGET');
    expect(dispatched).toBe(0);
  }, 180_000);

  it('caps guest linear memory independently of the V8 heap', async () => {
    const runtime = host();
    const artifact = await runtime.compile('export function run() { return new Uint8Array(70 * 1024 * 1024).length; }');
    await expect(runtime.execute(artifact, '[]', grant, async () => null)).rejects.toThrow();
  }, 180_000);

  it('rejects non-JSON results rather than silently turning NaN into null', async () => {
    const runtime = host();
    const artifact = await runtime.compile('export function run() { return NaN; }');
    await expect(runtime.execute(artifact, '[]', grant, async () => null)).rejects.toThrow();
  }, 180_000);

  it('bounds build-time initialization and releases the failed compilation slot', async () => {
    const runtime = host({ compileTimeoutMs: 15000 });
    await expect(runtime.compile('while (true) {} export function run() { return 1; }')).rejects.toThrow('TIMEOUT');
    const artifact = await runtime.compile('export function run() { return 2; }');
    expect(await runtime.execute(artifact, '[]', grant, async () => null)).toBe('2');
  }, 180_000);

  it('caps guest memory during module initialization before creating a snapshot', async () => {
    const runtime = host();
    await expect(runtime.compile('const data = new Uint8Array(70 * 1024 * 1024); export function run() { return data.length; }'))
      .rejects.toThrow('TYPESCRIPT_COMPILATION_FAILED');
  }, 180_000);
});

describe("a Program's own failures", () => {
  const failureOf = (promise: Promise<unknown>) => promise.then(() => { throw new Error('it did not fail'); }, (error: unknown) => error as Error);

  it('are its own when it throws, gives a response over the bounds, breaks its call bounds, stalls or runs out of time', async () => {
    const runtime = host();
    const own = async (source: string, inputs = '[]', of = grant) => {
      const failure = await failureOf(runtime.execute(await runtime.compile(source), inputs, of, async () => [1]));
      expect(failure).toBeInstanceOf(TypeScriptProgramFailure);
      return failure.message;
    };
    expect(await own('export function run(line) { throw new Error(`no such line: ${line}`); }', '["A"]')).toContain('no such line: A');
    expect(await own(`export function run() { return 'x'.repeat(300 * 1024); }`)).toContain('Program response exceeds 256 KiB');
    expect(await own(`import { invoke_tool } from '${api}';
      export async function run() { await invoke_tool('urn:tool:read', {}); return invoke_tool('urn:tool:read', {}); }`, '[]', { ...grant, maxCalls: 1 }))
      .toContain('BUDGET');
    expect(await own('export function run() { return new Promise(() => {}); }')).toContain('STALLED');
    // Its worker has to start it first, which counts: with too little time the failure is the host's.
    expect(await own('export function run() { while (true) {} }', '[]', { ...grant, timeoutMs: 2_000 })).toContain('TIMEOUT');
  }, 120000);

  it('are its own when its time runs out while it runs, not before its worker starts it or while it waits on the host', async () => {
    const runtime = host();
    const artifact = await runtime.compile(`import { invoke_tool } from '${api}';
      export async function run(then) {
        if (then === 'none') return 1;
        await invoke_tool('urn:tool:read', {});
        if (then === 'loop') while (true) {}
        return 2;
      }`);
    const timedOut = async (then: string, timeoutMs: number, dispatch: () => Promise<unknown>) => {
      const failure = await failureOf(runtime.execute(artifact, JSON.stringify([then]), { ...grant, timeoutMs }, dispatch));
      expect(failure.message).toBe('TYPESCRIPT_EXECUTION_TIMEOUT');
      return failure instanceof TypeScriptProgramFailure;
    };
    // Its worker has not started it when its time runs out: the host's.
    expect(await timedOut('none', 1, async () => 1)).toBe(false);
    // It waits on a call the host never answers: the host's.
    expect(await timedOut('wait', 1000, () => new Promise(() => {}))).toBe(false);
    // It loops once its call is answered: its own.
    expect(await timedOut('loop', 5_000, async () => 1)).toBe(true);
  }, 180_000);

  it('are not its own once a call it made failed in its run, whatever it does after', async () => {
    const runtime = host();
    // Once it has the call's failure, it says so with a call of its own, then does as `then` says.
    const artifact = await runtime.compile(`import { invoke_tool } from '${api}';
      export async function run(then) {
        try { await invoke_tool('urn:tool:read', {}); } catch (error) {
          if (then === 'rethrow') throw error;
          await invoke_tool('urn:tool:caught', {});
        }
        if (then === 'loop') while (true) {}
        throw new Error('after the call failed');
      }`);
    for (const [then, ending] of [['rethrow', 'the store is down'], ['throw', 'after the call failed'], ['loop', 'TYPESCRIPT_EXECUTION_TIMEOUT']]) {
      const called: string[] = [];
      const failure = await failureOf(runtime.execute(artifact, JSON.stringify([then]), { ...grant, timeoutMs: 5_000 }, async (effect) => {
        called.push((effect as { tool?: string }).tool ?? '');
        if (called.length === 1) throw new Error('the store is down');
        return null;
      }));
      // It got the call's failure, and ended as `then` says: not by any failure of the host's.
      expect(called).toEqual(then === 'rethrow' ? ['urn:tool:read'] : ['urn:tool:read', 'urn:tool:caught']);
      expect(failure.message).toContain(ending);
      expect(failure).not.toBeInstanceOf(TypeScriptProgramFailure);
    }
  }, 180_000);

  it('are its own when its source does not compile or is over the bounds; not when its compiler is busy or stopped', async () => {
    const runtime = host();
    expect(await failureOf(runtime.compile('export function run( {'))).toBeInstanceOf(TypeScriptCompilationFailure);
    const large = await failureOf(runtime.compile('x'.repeat(262145)));
    expect([large instanceof TypeScriptCompilationFailure, large.message]).toEqual([true, 'TYPESCRIPT_SOURCE_TOO_LARGE']);
    // Two compiles take the compiler: a third is turned away, not for its own source.
    const running = [runtime.compile('export function run() { return 1; }'), runtime.compile('export function run() { return 2; }')];
    const busy = await failureOf(runtime.compile('export function run() { return 3; }'));
    expect([busy instanceof TypeScriptCompilationFailure, busy.message]).toEqual([false, 'TYPESCRIPT_COMPILER_CAPACITY']);
    await Promise.all(running);
    const stopped = host();
    await stopped.stop();
    const refused = await failureOf(stopped.compile('export function run() { return 4; }'));
    expect([refused instanceof TypeScriptCompilationFailure, refused.message]).toEqual([false, 'TYPESCRIPT_HOST_STOPPED']);
    // Its initialization's snapshot writes files too: a failure there is not marked its source's.
    const init = await failureOf(runtime.compile('const data = new Uint8Array(70 * 1024 * 1024); export function run() { return data.length; }'));
    expect([init instanceof TypeScriptCompilationFailure, init.message.startsWith('TYPESCRIPT_COMPILATION_FAILED')]).toEqual([false, true]);
  }, 180_000);

  it('are its own to compile only as its compiler says: a compiler that cannot write its files fails for its own reasons', async () => {
    const runtime = host();
    // A compiler that answers as told, in place of the real one.
    const answering = (reply: Record<string, unknown>) => () => {
      const child = Object.assign(new EventEmitter(), {
        connected: true, kill: () => true,
        send: () => { setImmediate(() => child.emit('message', reply)); return true; },
      });
      return child;
    };
    const host_ = runtime as unknown as { child: unknown };
    host_.child = answering({ ok: false, error: 'Error: ENOSPC: no space left on device, write' });
    const full = await failureOf(runtime.compile('export function run() { return 5; }'));
    expect([full instanceof TypeScriptCompilationFailure, full.message])
      .toEqual([false, 'TYPESCRIPT_COMPILATION_FAILED: Error: ENOSPC: no space left on device, write']);
    host_.child = answering({ ok: false, error: 'Error: Build failed with 1 error', source: true });
    expect(await failureOf(runtime.compile('export function run() { return 6; }'))).toBeInstanceOf(TypeScriptCompilationFailure);
  }, 180_000);

  it('are its own when its memory runs out, as when it throws whatever it says; not when its value is not JSON', async () => {
    const runtime = host();
    const failed = async (source: string) => failureOf(runtime.execute(await runtime.compile(source), '[]', grant, async () => null));
    // Its engine reports its memory running out as the throw of a bare string: its own, as any throw of its own is.
    const exhausted = await failed('export function run() { return new Uint8Array(70 * 1024 * 1024).length; }');
    expect([exhausted instanceof TypeScriptProgramFailure, exhausted.message]).toEqual([true, 'out of memory']);
    for (const thrown of ['throw "out of memory"', 'throw new Error("out of memory")']) {
      expect(await failed(`export function run() { ${thrown}; }`)).toBeInstanceOf(TypeScriptProgramFailure);
    }
    // A value that is not JSON stops it in its engine, as a trap would: not its own.
    const notJson = await failed('export function run() { return NaN; }');
    expect([notJson instanceof TypeScriptProgramFailure, notJson.message]).toEqual([false, 'RuntimeError: unreachable']);
  }, 180_000);
});
