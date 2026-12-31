import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { runInventoryChildAtBoundary } from './_helpers/inventory-fault-child.js';

const children: ChildProcessWithoutNullStreams[] = [];
function start(source: string) {
  const child = spawn(process.execPath, ['-e', source], { stdio: ['pipe', 'pipe', 'pipe'] });
  children.push(child);
  return child;
}
afterEach(async () => {
  // A failing regression must itself still reap its fixture.
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) continue;
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    child.kill('SIGKILL');
    await closed;
  }
});

function expectReaped(child: ChildProcessWithoutNullStreams, closed: boolean) {
  expect(closed).toBe(true);
  expect(child.stdout.destroyed).toBe(true);
  expect(child.stderr.destroyed).toBe(true);
  expect(child.listenerCount('error')).toBe(0);
  expect(child.listenerCount('exit')).toBe(0);
  expect(child.stdout.listenerCount('data')).toBe(0);
  expect(child.stderr.listenerCount('data')).toBe(0);
  if (child.pid !== undefined) expect(() => process.kill(child.pid!, 0)).toThrow();
}

describe('inventory fault-child ownership', () => {
  it('reaps a child that never reaches its boundary before rejecting the watchdog', async () => {
    const child = start('setInterval(() => {}, 1000)');
    let closed = false;
    child.once('close', () => { closed = true; });
    await expect(runInventoryChildAtBoundary(child, 'never', undefined, 100))
      .rejects.toThrow('Inventory child waiting for never timed out');
    expect(child.signalCode).toBe('SIGKILL');
    expectReaped(child, closed);
  });

  it('kills at a reached boundary and waits for closed resources', async () => {
    const child = start('console.log("BOUNDARY:ready"); setInterval(() => {}, 1000)');
    let closed = false;
    child.once('close', () => { closed = true; });
    await expect(runInventoryChildAtBoundary(child, 'ready')).resolves.toMatchObject({ code: null, signal: 'SIGKILL' });
    expectReaped(child, closed);
  });

  it('preserves a failed boundary assertion after reaping the child', async () => {
    const child = start('console.log("BOUNDARY:ready"); setInterval(() => {}, 1000)');
    const cause = new Error('original boundary assertion');
    let closed = false;
    child.once('close', () => { closed = true; });
    await expect(runInventoryChildAtBoundary(child, 'ready', async () => { throw cause; })).rejects.toBe(cause);
    expectReaped(child, closed);
  });

  it('reports an early exit after draining its diagnostics', async () => {
    const child = start('process.stderr.write("early failure"); process.exitCode = 7');
    let closed = false;
    child.once('close', () => { closed = true; });
    await expect(runInventoryChildAtBoundary(child, 'missing')).rejects.toThrow(/code 7[\s\S]*early failure/u);
    expectReaped(child, closed);
  });

  it('preserves a spawn failure without waiting for an exit event that never arrives', async () => {
    const child = spawn('/nonexistent/dkg-inventory-child', [], { stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child);
    let closed = false;
    child.once('close', () => { closed = true; });
    await expect(runInventoryChildAtBoundary(child, 'missing')).rejects.toMatchObject({ code: 'ENOENT' });
    expectReaped(child, closed);
  });
});
