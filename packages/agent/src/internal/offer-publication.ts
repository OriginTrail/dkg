// SPDX-License-Identifier: Apache-2.0
// Direct VM callers can select a wallet or publisher independently of the
// seller. Coordinate on the store before either side reads or stages a share.
type Active = { seller?: symbol; direct: number };
const publications = new WeakMap<object, Map<string, Active>>();

export async function withOfferPublication<T>(
  store: object, graph: string, name: string,
  request: { seller: symbol } | { direct: true; owner?: symbol },
  run: () => Promise<T>,
): Promise<T> {
  const rows = publications.get(store) ?? new Map<string, Active>();
  const key = JSON.stringify([graph, name]);
  const active = rows.get(key) ?? { direct: 0 };
  // The seller already holds the draft lock across promotion and submission.
  // Reject competing requests before mutation instead of waiting in a wallet
  // callback or publishing a different version after the first one finishes.
  if ('direct' in request && active.seller && active.seller === request.owner) return run();
  if (active.seller || ('seller' in request && active.direct)) {
    throw Object.assign(new Error('A publication for this assertion is in progress. Retry after it finishes.'),
      { code: 'ASSERTION_PUBLICATION_IN_PROGRESS' });
  }
  if ('seller' in request) active.seller = request.seller;
  else active.direct++;
  rows.set(key, active);
  publications.set(store, rows);
  try { return await run(); }
  finally {
    if ('seller' in request) delete active.seller;
    else active.direct--;
    if (!active.seller && !active.direct) rows.delete(key);
  }
}
