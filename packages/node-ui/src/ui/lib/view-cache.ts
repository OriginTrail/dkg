// SPDX-License-Identifier: Apache-2.0
import { ReadCache } from './read-cache.js';
import { currentApiToken } from './apiToken.js';

// Only explicitly named, read-only views use this tab-local cache. Account
// selections and request parameters are part of the key. A token switch
// replaces the entire map, including the destination of late completions.
const cache = () => new ReadCache<unknown>(8 * 1024 * 1024, 32);
let token: string | undefined;
let entries = cache();

export function viewSession() {
  const current = currentApiToken();
  if (token !== current) {
    token = current;
    entries = cache();
  }
  return current ? entries : undefined;
}

export type ViewParam = string | number | boolean | null | undefined;

export function viewKey(name: string, params: readonly ViewParam[]): string {
  return JSON.stringify([name, ...params.map(p => [typeof p, typeof p === 'number' ? String(p) : p])]);
}

export function cachedView<T>(session: ReturnType<typeof viewSession>, key: string | undefined) {
  return session && key ? (session.get(key, 60_000) as T | undefined) ?? null : null;
}

export function keepView(session: ReturnType<typeof viewSession>, key: string | undefined, value: unknown) {
  if (!session || !key || value == null || session !== viewSession()) return;
  session.set(key, value);
}
