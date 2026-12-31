// SPDX-License-Identifier: Apache-2.0
/**
 * Compiles asked ahead of any run take turns on their TypeScript host: one at
 * a time on each host, in the order asked, a failed one holding no other
 * back, and one whose signal stopped while it waited never started. Hosts do
 * not wait for each other's.
 */
import { describe, expect, it } from 'vitest';
import { compileInBackground } from '../src/semantic-runtime-background-compiles.js';

/** A host whose compiles finish only when released, keeping what it was asked and how many it ran at once. */
function heldHost() {
  const asked: string[] = [];
  const held = new Map<string, { release: () => void; fail: (error: Error) => void }>();
  let running = 0;
  let most = 0;
  const host = {
    compile: (source: string) => new Promise<never>((resolve, reject) => {
      asked.push(source);
      most = Math.max(most, ++running);
      const settle = () => { running--; };
      held.set(source, {
        release: () => { settle(); resolve({ directory: '', hash: source, manifest: '', source } as never); },
        fail: (error) => { settle(); reject(error); },
      });
    }),
  };
  return { host, asked, held, most: () => most };
}
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('compiles in the background', () => {
  it('take turns on one host, in the order asked, a failed one holding no other back', async () => {
    const { host, asked, held, most } = heldHost();
    const [a, b, c] = ['a', 'b', 'c'].map((source) => compileInBackground(host, source));
    await settled();
    expect(asked).toEqual(['a']);
    held.get('a')!.release();
    await expect(a).resolves.toMatchObject({ hash: 'a' });
    await settled();
    expect(asked).toEqual(['a', 'b']);
    held.get('b')!.fail(new Error('TYPESCRIPT_COMPILATION_FAILED: unexpected token'));
    await expect(b).rejects.toThrow('unexpected token');
    await settled();
    expect(asked).toEqual(['a', 'b', 'c']);
    held.get('c')!.release();
    await expect(c).resolves.toMatchObject({ hash: 'c' });
    expect(most()).toBe(1);
  });

  it('never waits for another host\'s', async () => {
    const [one, two] = [heldHost(), heldHost()];
    void compileInBackground(one.host, 'held');
    const other = compileInBackground(two.host, 'other');
    await settled();
    expect([one.asked, two.asked]).toEqual([['held'], ['other']]);
    two.held.get('other')!.release();
    await expect(other).resolves.toMatchObject({ hash: 'other' });
    one.held.get('held')!.release();
  });

  it('never starts one whose signal stopped while it waited its turn', async () => {
    const { host, asked, held } = heldHost();
    const first = compileInBackground(host, 'first');
    const stop = new AbortController();
    const stopped = compileInBackground(host, 'stopped', stop.signal);
    const next = compileInBackground(host, 'next');
    stop.abort();
    await settled();
    expect(asked).toEqual(['first']);
    held.get('first')!.release();
    await expect(first).resolves.toMatchObject({ hash: 'first' });
    await expect(stopped).rejects.toThrow();
    await settled();
    expect(asked).toEqual(['first', 'next']);
    held.get('next')!.release();
    await expect(next).resolves.toMatchObject({ hash: 'next' });
  });
});
