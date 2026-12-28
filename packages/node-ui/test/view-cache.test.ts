// @vitest-environment happy-dom
import React, { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { fetchPerTypeStats } from '../src/ui/api.js';
import { useViewFetch } from '../src/ui/hooks.js';
import { ViewRequest, viewSession } from '../src/ui/lib/view-cache.js';

afterEach(() => {
  delete window.__DKG_TOKEN__;
  viewSession();
  vi.restoreAllMocks();
});

it('shows the prior answer while refreshing, isolated by account, arguments and token', async () => {
  window.__DKG_TOKEN__ = 'first';
  const container = document.createElement('div');
  const root = createRoot(container);
  const pending: Array<(value: string) => void> = [];
  const fetcher = () => new Promise<string>(resolve => pending.push(resolve));
  const rows = new ViewRequest((_page: number) => fetcher());
  function Host({ account, page }: { account: string; page: number }) {
    const { data, refreshing } = useViewFetch(rows, [page], 0, { scope: account });
    return React.createElement('span', null, data ?? '-', refreshing ? ' refreshing' : '');
  }
  const show = (account: string, page = 1) => act(() => { root.render(React.createElement(Host, { account, page })); });
  const leave = () => act(() => { root.render(null); });
  const resolve = (value: string) => act(async () => { pending.shift()!(value); });
  try {
    show('one');
    await resolve('previous');
    leave();
    show('one');
    expect(container.textContent).toBe('previous refreshing');
    await resolve('new');
    expect(container.textContent).toBe('new');
    show('one', 2);
    expect(container.textContent).toBe('-');
    await resolve('page two');
    show('two');
    expect(container.textContent).toBe('-');
    window.__DKG_TOKEN__ = 'second';
    show('one');
    expect(container.textContent).toBe('-');
    await resolve('late account');
    expect(container.textContent).toBe('-');
    await resolve('second token');
    expect(container.textContent).toBe('second token');
    leave();
    window.__DKG_TOKEN__ = 'first';
    show('one');
    expect(container.textContent).toBe('-');
  } finally { act(() => root.unmount()); }
});

it('bounds the cache, drops expired responses and ignores late completions after a token switch', () => {
  expect(viewSession()).toBeUndefined();
  window.__DKG_TOKEN__ = 'old';
  const session = viewSession()!;
  const rows = new ViewRequest(async (page: number) => page);
  const other = new ViewRequest(async (page: number) => String(page));
  expect(rows.bind([1], null).key).not.toBe(rows.bind([1], undefined).key);
  for (let i = 0; i < 40; i++) rows.bind([i]).keep(session, i);
  expect(rows.bind([8]).cached(session)).toBe(8);
  expect(rows.bind([0]).cached(session)).toBeNull();
  expect(rows.bind([39]).cached(session)).toBe(39);
  expect(other.bind([39]).cached(session)).toBeNull();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_001);
  expect(rows.bind([39]).cached(session)).toBeNull();
  window.__DKG_TOKEN__ = 'new';
  rows.bind([1]).keep(session, 1);
  expect(rows.bind([1]).cached(viewSession())).toBeNull();
});

it.each([401, 403])('removes visible and saved answers after a %i', async status => {
  window.__DKG_TOKEN__ = 'restricted';
  window.sessionStorage.setItem('__dkg_401_reloaded', '1');
  const container = document.createElement('div');
  const root = createRoot(container);
  let reject!: (e: unknown) => void;
  const fetcher = vi.fn(() => new Promise<string>((_, fail) => { reject = fail; })).mockResolvedValueOnce('private');
  const restricted = new ViewRequest(fetcher);
  let refresh!: () => void;
  function Host() {
    const result = useViewFetch(restricted, [], 0);
    refresh = result.refresh;
    return React.createElement('span', null, result.data ?? '-');
  }
  try {
    await act(async () => root.render(React.createElement(Host)));
    expect(container.textContent).toBe('private');
    act(() => { refresh(); });
    await act(async () => { reject({ status, message: 'denied' }); });
    expect(container.textContent).toBe('-');
    act(() => root.render(null));
    act(() => root.render(React.createElement(Host)));
    expect(container.textContent).toBe('-');
  } finally {
    act(() => root.unmount());
    window.sessionStorage.removeItem('__dkg_401_reloaded');
  }
});

it('loads expanded failures when the selected phase returns in a different period', async () => {
  const api = await import('../src/ui/api.js');
  const hotspots = { hotspots: [{ operation_name: 'sync', phase: 'read', error_count: 1 }] };
  vi.spyOn(api, 'fetchErrorHotspots').mockResolvedValue(hotspots as never);
  const failures = vi.spyOn(api, 'fetchFailedOperations').mockResolvedValue({ operations: [] } as never);
  const { HealthTab } = await import('../src/ui/pages/Operations.js');
  window.__DKG_TOKEN__ = 'operator';
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(React.createElement(HealthTab)));
    await act(async () => { container.querySelector('tr[aria-expanded]')!.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    expect(failures).toHaveBeenCalledTimes(1);
    const period = container.querySelector('select')!;
    await act(async () => {
      period.value = '1h';
      period.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(failures).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'read', operationName: 'sync', periodMs: 3_600_000 }));
  } finally { act(() => root.unmount()); }
});

it('keeps the automatic bucket out of the statistics request and separates a fixed bucket', async () => {
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ buckets: [], types: [], series: {} }));
  const request = new ViewRequest(fetchPerTypeStats);
  const auto = request.bind([60_000, undefined]);
  const fixed = request.bind([60_000, 1_000]);
  expect(auto.key).not.toBe(fixed.key);
  await auto.load();
  await fixed.load();
  expect(send.mock.calls.map(([url]) => String(url))).toEqual([
    '/api/per-type-stats?periodMs=60000',
    '/api/per-type-stats?periodMs=60000&bucketMs=1000',
  ]);
});
