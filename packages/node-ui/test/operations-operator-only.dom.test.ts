// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpError, OPERATOR_ONLY_MESSAGE } from '../src/ui/http.js';

const mocks = vi.hoisted(() => ({
  fetchOperationsWithPhases: vi.fn(),
  fetchErrorHotspots: vi.fn(),
  fetchNodeLog: vi.fn(),
  fetchReplicationPerCg: vi.fn(),
}));
vi.mock('../src/ui/api.js', async (original) => ({
  ...(await original<typeof import('../src/ui/api.js')>()),
  ...mocks,
  fetchStatus: vi.fn(async () => ({})),
  fetchSuccessRates: vi.fn(async () => ({ rates: [] })),
  fetchPerTypeStats: vi.fn(async () => ({ buckets: [], types: [], series: {} })),
  fetchReplicationSummary: vi.fn(async () => ({})),
  fetchReplicationCursors: vi.fn(async () => ({ cursors: [] })),
  fetchReplicationTimeline: vi.fn(async () => ({ buckets: [] })),
}));

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let Page: typeof import('../src/ui/pages/Operations.js').ObservabilitySection;
let root: Root;
let host: HTMLDivElement;

// The page pulls in the chart library; load it once, outside the test timeouts.
beforeAll(async () => { ({ ObservabilitySection: Page } = await import('../src/ui/pages/Operations.js')); }, 60_000);
beforeEach(async () => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
async function open(tab: string) {
  await act(async () => root.render(React.createElement(MemoryRouter, null, React.createElement(Page))));
  await settle();
  await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent === tab)!.click());
  await settle();
  return host.textContent ?? '';
}

const TABS = [
  ['All operations', mocks.fetchOperationsWithPhases, { operations: [], total: 0 }, 'No operations recorded'],
  ['Errors', mocks.fetchErrorHotspots, { hotspots: [] }, 'No errors in this period'],
  ['Replication', mocks.fetchReplicationPerCg, { rows: [] }, 'No activity in this period'],
  ['Logs', mocks.fetchNodeLog, { lines: [], totalSize: 0 }, 'No log lines found'],
] as const;

describe('the operator-only tabs of the operations page', () => {
  it.each(TABS)('%s: shows what the node answers', async (tab, fetch, answer, empty) => {
    fetch.mockResolvedValue(answer);
    const shown = await open(tab);
    expect(shown).toContain(empty);
    expect(shown).not.toContain(OPERATOR_ONLY_MESSAGE);
  });

  it.each(TABS)('%s: says that only the operator can see it', async (tab, fetch, _answer, empty) => {
    fetch.mockRejectedValue(new HttpError(403, 'refused'));
    const shown = await open(tab);
    expect(shown).toContain(OPERATOR_ONLY_MESSAGE);
    expect(shown).not.toContain(empty);
  });
});
