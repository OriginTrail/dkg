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

type Session = ReturnType<typeof viewSession>;
let sequence = 0;

// A descriptor owns the loader, the argument types and an unforgeable
// per-instance namespace. Create it once at module scope.
export class ViewRequest<Args extends ViewParam[], T> {
  private readonly id = ++sequence;
  constructor(private readonly fetcher: (...args: Args) => Promise<T>) {}

  bind(params: Args, scope?: ViewParam) {
    const key = JSON.stringify([this.id, ...[scope, ...params].map(p => [typeof p, typeof p === 'number' ? String(p) : p])]);
    return {
      key,
      load: () => this.fetcher(...params),
      cached: (session: Session): T | null => (session?.get(key, 60_000) as T | undefined) ?? null,
      keep: (session: Session, value: T) => {
        if (session && value != null && session === viewSession()) session.set(key, value);
      },
    };
  }
}

export type ViewRead<T> = ReturnType<ViewRequest<[], T>['bind']>;
