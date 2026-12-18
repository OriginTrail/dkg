import { expect, it, vi } from 'vitest';
import { peerPromotions } from '../src/ui/peer-promotions.js';
import { post } from '../src/ui/http.js';
import { buildLifecycleActivityRows } from '../src/ui/hooks/useProjectActivity.js';

vi.mock('../src/ui/http.js', () => ({ post: vi.fn() }));

it('renders typed remote promotions without constructing a browser query', async () => {
  const op = { eventUri: 'urn:op', agentUri: 'did:dkg:agent:b', kind: 'promoted', publishedAt: '2026-01-01T00:00:00Z' };
  vi.mocked(post).mockResolvedValueOnce({ events: [
    { ...op, subjectUri: 'urn:ka', subGraph: 'sales' },
    { ...op, eventUri: 'urn:legacy', subjectUri: 'urn:root' },
  ] });
  const peer = await peerPromotions('cg');
  expect(post).toHaveBeenCalledWith('/api/query/peer-promotions', { contextGraphId: 'cg' });
  expect(buildLifecycleActivityRows(peer)).toMatchObject([
    { authorUri: 'did:dkg:agent:b', entity: { uri: 'urn:ka' }, subGraph: 'sales', event: 'promoted' },
    { entity: { uri: 'urn:root' }, event: 'promoted' },
  ]);
});
