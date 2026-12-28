// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { holdJoinApproval, keyedLock, withJoinApprovalLock } from '../src/requester-join-locks.js';

/** A task that reports when it starts, and ends when told to. */
function task(started: string[], name: string) {
  let end!: (error?: Error) => void;
  const ended = new Promise<string>((resolve, reject) => {
    end = (error) => { if (error === undefined) resolve(name); else reject(error); };
  });
  return { end, run: () => { started.push(name); return ended; } };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('keyedLock', () => {
  it('runs tasks of one key one after the other, and goes on after one that failed', async () => {
    const withLock = keyedLock<object>();
    const owner = {};
    const started: string[] = [];
    const [first, second, third] = ['first', 'second', 'third'].map((name) => task(started, name));
    const results = Promise.allSettled([first!, second!, third!].map(({ run }) => withLock(owner, 'graph', run)));
    await settle();
    expect(started).toEqual(['first']);
    first!.end(new Error('store busy'));
    await settle();
    expect(started).toEqual(['first', 'second']);
    second!.end();
    await settle();
    expect(started).toEqual(['first', 'second', 'third']);
    third!.end();
    expect(await results).toEqual([
      { status: 'rejected', reason: new Error('store busy') },
      { status: 'fulfilled', value: 'second' }, { status: 'fulfilled', value: 'third' },
    ]);
  });

  it('holds up neither another key, nor another owner, nor another lock', async () => {
    const [withLock, withOther] = [keyedLock<object>(), keyedLock<object>()];
    const [owner, other] = [{}, {}];
    const started: string[] = [];
    const tasks = ['held', 'key', 'owner', 'lock', 'next'].map((name) => task(started, name));
    const [held, key, ofOwner, lock, next] = tasks.map(({ run }) => run);
    const results = Promise.all([
      withLock(owner, 'graph', held!), withLock(owner, 'other graph', key!), withLock(other, 'graph', ofOwner!),
      withOther(owner, 'graph', lock!), withLock(owner, 'graph', next!),
    ]);
    await settle();
    expect(started).toEqual(['held', 'key', 'owner', 'lock']);
    for (const { end } of tasks) end();
    expect(await results).toEqual(['held', 'key', 'owner', 'lock', 'next']);
  });
});

describe('holdJoinApproval', () => {
  it('holds the lock until it is given back, for whoever is next', async () => {
    const owner = {};
    const started: string[] = [];
    const reader = task(started, 'reader');
    const release = await holdJoinApproval(owner, 'request');
    const read = withJoinApprovalLock(owner, 'request', reader.run);
    const next = holdJoinApproval(owner, 'request').then((releaseNext) => { started.push('next'); return releaseNext; });
    await (await holdJoinApproval(owner, 'another request'))();
    await settle();
    expect(started).toEqual([]);
    release();
    await settle();
    expect(started).toEqual(['reader']);
    reader.end();
    expect(await read).toBe('reader');
    (await next)();
    expect(started).toEqual(['reader', 'next']);
  });
});
