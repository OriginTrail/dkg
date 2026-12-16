// SPDX-License-Identifier: Apache-2.0
import { currentApiToken } from './apiToken.js';

// Only explicitly named, read-only views use this tab-local cache. Account
// selections and request parameters are part of the key. A token switch
// replaces the entire map, including the destination of late completions.
const MAX_ENTRIES = 32;
const MAX_AGE = 60_000;
type Entry = { value: unknown; expires: number };
let token: string | undefined;
let entries = new Map<string, Entry>();

export function viewSession() {
  const current = currentApiToken();
  if (token !== current) {
    token = current;
    entries = new Map();
  }
  return current ? entries : undefined;
}

export function viewKey(name: string, params: readonly unknown[]): string | undefined {
  if (!params.every(p => p === null || p === undefined || typeof p === 'string' || typeof p === 'boolean'
    || (typeof p === 'number' && Number.isFinite(p)))) return undefined;
  return JSON.stringify([name, ...params.map(p => [typeof p, p])]);
}

export function cachedView<T>(session: ReturnType<typeof viewSession>, key: string | undefined) {
  if (!session || !key) return null;
  const entry = session.get(key);
  return entry && entry.expires > Date.now() ? entry.value as T : null;
}

export function keepView(session: ReturnType<typeof viewSession>, key: string | undefined, value: unknown) {
  if (!session || !key || session !== viewSession()) return;
  session.delete(key);
  if (session.size >= MAX_ENTRIES) session.delete(session.keys().next().value!);
  session.set(key, { value, expires: Date.now() + MAX_AGE });
}
