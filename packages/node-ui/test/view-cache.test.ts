// @vitest-environment happy-dom
import React, { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { useFetch } from '../src/ui/hooks.js';
import { cachedView, keepView, viewKey, viewSession } from '../src/ui/lib/view-cache.js';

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
  function Host({ account, page }: { account: string; page: number }) {
    const { data, refreshing } = useFetch(fetcher, [page], 0, { scope: account, view: 'rows' });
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
  expect(viewKey('rows', [{}])).toBeUndefined();
  expect(viewKey('rows', [null])).not.toBe(viewKey('rows', [undefined]));
  for (let i = 0; i < 40; i++) keepView(session, String(i), i);
  expect(session.size).toBe(32);
  expect(cachedView(session, '0')).toBeNull();
  expect(cachedView(session, '39')).toBe(39);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_001);
  expect(cachedView(session, '39')).toBeNull();
  window.__DKG_TOKEN__ = 'new';
  keepView(session, 'late', 'old value');
  expect(cachedView(viewSession(), 'late')).toBeNull();
});
