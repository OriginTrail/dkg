// SPDX-License-Identifier: Apache-2.0

/** What a walk over a member's records gives out and keeps, part by part, and for how long a node keeps its place. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contextGraphSharedMemoryMetaUri } from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';
import { DURABLE_DATA_SYNC_SESSION_TTL_MS } from '../src/sync/durable-session.js';
import { MAX_KEPT_PLACES, MemberSharePlace, MemberSharePlaces } from '../src/sync/requester/member-share-places.js';
import { MAX_WAITING_HEAD_BYTES, MemberShareWalk, type MemberShareScope } from '../src/sync/requester/member-share-walk.js';

const AUTHOR = `0x${'22'.repeat(20)}`;
const CG = `0x${'11'.repeat(20)}/walk`;
const META = contextGraphSharedMemoryMetaUri(CG);
const scope: MemberShareScope = { contextGraphId: CG, members: new Set([AUTHOR]), oldest: 0, includeRootScope: true };
const DKG = 'http://dkg.io/ontology/';
const ualOf = (number: number) => `did:dkg:evm:31337/${AUTHOR}/${number}`;
const rowsOf = (subject: string, values: Record<string, string>): Quad[] => Object.entries(values)
  .map(([name, value]) => ({ subject, predicate: `${DKG}${name}`, object: value.startsWith('did:') ? value : `"${value}"`, graph: META }));
const head = (number: number, ...operations: string[]): Quad[] => operations.flatMap((shareOperationId) => rowsOf(`${ualOf(number)}#dkg-swm-head`, { shareOperationId }));
const record = (number: number, operation: string, version = '1', more: Record<string, string> = {}): Quad[] => rowsOf(`urn:dkg:share:${CG}:${operation}`, {
  contextGraphId: CG, kaUal: ualOf(number), assertionVersion: version, publicQuadsDigest: `sha256:${'ab'.repeat(32)}`, publicQuadsCount: '1',
  publisherPeerId: 'peer', accessPolicy: 'public', publishedAt: '2026-12-20T00:00:00.000Z', shareOperationId: operation, ...more,
});
const slice = () => undefined;
const given = (candidates: Awaited<ReturnType<MemberShareWalk['read']>>) => candidates
  .map(({ kaUal, version, records }) => [Number(kaUal.split('/').at(-1)), Number(version), records.map(({ terms }) => terms.shareOperationId)]);

describe('a walk over a member\'s records', () => {
  it('gives a share out once all records that its head names have been read, in its latest version', async () => {
    const walk = new MemberShareWalk();
    expect(await walk.read([...head(1, 'a', 'd'), ...head(2, 'b')], false, scope, slice)).toEqual([]);
    expect(walk.left).toBe(1);
    // The last record of a part may go on in the next one.
    expect(given(await walk.read([...record(1, 'a'), ...record(2, 'b')], false, scope, slice))).toEqual([]);
    expect(given(await walk.read([...record(9, 'c'), ...record(1, 'd', '2')], false, scope, slice))).toEqual([[2, 1, ['b']]]);
    expect(walk.left).toBe(1);
    expect(given(await walk.read([], true, scope, slice))).toEqual([[1, 2, ['d']]]);
    expect(walk.left).toBe(0);
  });

  it('gives out at the end what came of a head\'s records, and tells of the heads without any', async () => {
    const walk = new MemberShareWalk();
    expect(await walk.read([...head(1, 'a', 'x'), ...head(2, 'y'), ...record(1, 'a')], false, scope, slice)).toEqual([]);
    expect(given(await walk.read([], true, scope, slice))).toEqual([[1, 1, ['a']]]);
    expect(walk.left).toBe(1);
  });

  it('keeps the start of a cut record when a part brings no rows', async () => {
    const [walk, rows] = [new MemberShareWalk(), record(1, 'a')];
    await walk.read([...head(1, 'a'), ...rows.slice(0, 4)], false, scope, slice);
    expect(await walk.read([], false, scope, slice)).toEqual([]);
    expect(given(await walk.read(rows.slice(4), true, scope, slice))).toEqual([[1, 1, ['a']]]);
  });

  it('counts a share as looked at whose record names another asset, another author or an earlier time', async () => {
    const walk = new MemberShareWalk();
    const other = `did:dkg:evm:31337/0x${'33'.repeat(20)}/3`;
    expect(await walk.read([
      ...head(1, 'a'), ...head(2, 'b'), ...head(3, 'c'), ...record(7, 'a'), ...record(2, 'b', '1', { publishedAt: '1969-01-01T00:00:00.000Z' }),
      ...record(3, 'c', '1', { kaUal: other }),
    ], true, scope, slice)).toEqual([]);
    expect(walk.left).toBe(0);
  });

  it('holds heads and records only up to a limit, and counts the others', async () => {
    const [long, heads] = ['x'.repeat(1024 * 1024), 40];
    const walk = new MemberShareWalk();
    await walk.read(Array.from({ length: heads }, (_, index) => head(index + 1, `${long}${index}`)).flat(), false, scope, slice);
    await walk.read(head(99, 'last'), false, scope, slice);
    await walk.read([], true, scope, slice);
    expect(walk.left).toBe(heads + 1);
    expect((walk as unknown as { waitingBytes: number }).waitingBytes).toBeLessThanOrEqual(MAX_WAITING_HEAD_BYTES);

    // A record that waits for another one of its head counts, too.
    const records = new MemberShareWalk();
    await records.read(Array.from({ length: heads }, (_, index) => head(index + 1, `a${index}`, `z${index}`)).flat(), false, scope, slice);
    for (let index = 0; index < heads; index += 1) await records.read([...record(index + 1, `a${index}`, '1', { note: long }), ...head(100, 'end')], false, scope, slice);
    expect((records as unknown as { waitingBytes: number }).waitingBytes).toBeLessThanOrEqual(MAX_WAITING_HEAD_BYTES);
    expect(records.left).toBeGreaterThan(heads);
  });
});

describe('the places that a node keeps', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('are given back once, for as long as the member keeps its session, and only a few at a time', () => {
    const places = new MemberSharePlaces();
    const [one, two] = [new MemberSharePlace(), new MemberSharePlace()];
    places.keep('one', one);
    expect([places.take('one'), places.take('one')]).toEqual([one, undefined]);
    places.keep('one', one);
    vi.advanceTimersByTime(DURABLE_DATA_SYNC_SESSION_TTL_MS - 1);
    places.keep('two', two);
    vi.advanceTimersByTime(1);
    expect(places.size).toBe(1);
    expect(places.take('two')).toBe(two);
    for (let index = 0; index <= MAX_KEPT_PLACES; index += 1) places.keep(`many-${index}`, one);
    expect(places.size).toBe(MAX_KEPT_PLACES);
    expect(places.take('many-0')).toBeUndefined();
  });
});
