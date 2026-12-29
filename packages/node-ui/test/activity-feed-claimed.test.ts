// @vitest-environment happy-dom

import React, { act } from 'react';
import { expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { ActivityFeed } from '../src/ui/components/ActivityFeed.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

it('marks the agent of a share that only claims it, and leaves a known one as it was', async () => {
  const event = (root: string, extra = {}) => ({ rootUri: root, agent: 'did:dkg:agent:0x1', opUri: `urn:op:${root}`, publishedAt: '2026-05-22T10:00:00Z', ...extra });
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(ActivityFeed, {
      entities: [], onSelectEntity: vi.fn(), swmEvents: [event('urn:e:known'), event('urn:e:claimed', { claimed: true })],
    }));
  });
  const rows = [...container.querySelectorAll('.v10-activity-feed-row')];
  expect(rows).toHaveLength(2);
  expect(rows.filter((row) => row.textContent?.includes('Not proven')).map((row) => row.querySelector('.v10-activity-feed-title-text')?.textContent)).toEqual(['claimed']);
  await act(async () => { root.unmount(); });
});
