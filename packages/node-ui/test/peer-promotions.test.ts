import { expect, it, vi } from 'vitest';
import { peerPromotions, peerPromotionQuery } from '../src/ui/hooks/usePeerPromotions.js';
import { postQueryDeduped } from '../src/ui/query-api.js';
import { buildLifecycleActivityRows } from '../src/ui/hooks/useProjectActivity.js';

vi.mock('../src/ui/query-api.js', () => ({ postQueryDeduped: vi.fn() }));

it('shows remote KA and legacy operations even when local lifecycle events are empty', async () => {
  const op = { op: '<urn:op>', agent: { value: 'did:dkg:agent:b' }, ts: '"2026-01-01T00:00:00Z"' };
  vi.mocked(postQueryDeduped).mockResolvedValueOnce({ result: { bindings: [
    { ...op, subject: '"urn:ka"', subGraph: '"sales"' },
    { ...op, op: 'urn:legacy', subject: '"urn:root"' }, op,
  ] } } as never);
  const peer = await peerPromotions('cg', '12D3own');
  expect(postQueryDeduped).toHaveBeenCalledWith({
    contextGraphId: 'cg', includeContextGraphPartitions: true, includeSharedMemoryMeta: true,
    sparql: peerPromotionQuery('12D3own'),
  });
  expect(buildLifecycleActivityRows(peer)).toMatchObject([
    { authorUri: 'did:dkg:agent:b', entity: { uri: 'urn:ka' }, subGraph: 'sales', event: 'promoted' },
    { entity: { uri: 'urn:root' }, event: 'promoted' },
  ]);
});

it('groups bundles before the cap and never interpolates arbitrary text', () => {
  expect(peerPromotionQuery('12D3own')).toMatch(/FILTER\(STR\(\?peer\) != "12D3own"\)[\s\S]+GROUP BY \?op.*LIMIT 40/);
  expect(() => peerPromotionQuery('bad"')).toThrow();
});
