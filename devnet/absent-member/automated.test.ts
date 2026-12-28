// SPDX-License-Identifier: Apache-2.0
/** One-off measurement: what a node of a private graph answers from its first second after a restart. */
import { beforeAll, describe, expect, it } from 'vitest';
import { detectDevnet } from '../_bootstrap/harness';
import { restart, watchThrough, type Ask } from '../answers-on-every-store/nodes';
import {
  PUBLISHED, SHARED, api, createPrivateGraph, identify, joinGraph, publish, say, share, untilReads,
  type Asset, type Person,
} from './away-devnet';

const MINUTE = 60_000;
let curator: Person;
let member: Person;

beforeAll(async () => {
  const found = await detectDevnet();
  if (!found) throw new Error('No devnet runs here.');
  curator = await identify(found.nodes[5]!);
  member = await identify(found.nodes[6]!);
});

const WAYS = [
  { name: 'shared view', options: { view: 'shared-working-memory' }, shows: 'shared' },
  { name: 'verifiable view', options: { view: 'verifiable-memory' }, shows: 'published' },
  { name: 'published and shared together', options: { includeSharedMemory: true }, shows: 'both' },
] as const;

describe('a private graph after a restart', () => {
  it('answers', async () => {
    const graph = await createPrivateGraph(curator, 'reads', [member]);
    await joinGraph(member, graph);
    const published: Asset[] = [];
    for (const label of ['p1', 'p2']) published.push(await publish(curator, await share(curator, graph, label)));
    const shared: Asset[] = [];
    for (const label of ['s1', 's2', 's3']) shared.push(await share(curator, graph, label));
    await untilReads(member, shared, [SHARED], 4 * MINUTE);
    await untilReads(member, published, [PUBLISHED], 4 * MINUTE);

    const shown = { shared, published, both: [...published, ...shared] };
    const asks: Ask[] = WAYS.map((way) => ({
      name: way.name, contextGraphId: graph.id, options: way.options,
      sparql: 'SELECT DISTINCT ?s ?o WHERE { ?s <urn:absent-member:value> ?o }',
      right: shown[way.shows].map((asset) => ({ s: asset.subject, o: asset.value })),
    }));
    for (const [who, node] of [['member', member], ['curator', curator], ['member', member], ['member', member]] as const) {
      const watched = await watchThrough(node, asks, restart, 8 * MINUTE);
      say(`READS ${who} right after ${watched.rightAfterMs === null ? 'never' : Math.round(watched.rightAfterMs / 1000)} s\n${watched.seen.map((line) => `READS ${who} | ${line.slice(0, 230)}`).join('\n')}`);
      const status = await api(node, 'GET', '/api/status');
      expect(status.status).toBe(200);
    }
  }, 45 * MINUTE);
});
