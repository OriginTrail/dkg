// SPDX-License-Identifier: Apache-2.0

/**
 * GH#3134 — which shares of a full author catalog have a claim to its free rows. An unpublished
 * share that is revised keeps its version number, so the catalog takes its row off in one signed
 * version and puts it back in the next (`catalog-exact-set-plan.ts`). When something comes in
 * between, the rows are chosen again from a catalog that lacks it, and without a claim the free row
 * would go to the share that has waited longest. So the assets chosen last keep their claim until a
 * projection has gone through. Kept in memory: after a restart the caller asks the catalog version
 * before the applied one.
 */
const CLAIMS_V1 = new WeakMap<object, Map<string, ReadonlySet<string>>>();
const NONE: ReadonlySet<string> = new Set();

/** The claims of one graph and author; undefined until this process has prepared its catalog once. */
export function listRowClaimsV1(owner: object, scope: string): ReadonlySet<string> | undefined {
  return CLAIMS_V1.get(owner)?.get(scope);
}

export function claimListRowsV1(owner: object, scope: string, assets: readonly Readonly<{ seal: Readonly<{ kaUal: string }> }>[]): void {
  let scopes = CLAIMS_V1.get(owner);
  if (scopes === undefined) CLAIMS_V1.set(owner, scopes = new Map());
  scopes.set(scope, assets.length === 0 ? NONE : new Set(assets.map(({ seal }) => seal.kaUal)));
}

/** The catalog holds every asset chosen for it. */
export function settleListRowClaimsV1(owner: object, scope: string): void {
  claimListRowsV1(owner, scope, []);
}
