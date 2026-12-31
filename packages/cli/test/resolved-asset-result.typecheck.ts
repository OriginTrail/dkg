// resolveKA is published with a result that names one root; code written for it goes on reading that.
import type { LegacyResolveKAResult, QueryEngine } from '@origintrail-official/dkg-query';

type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type AssertTrue<Value extends true> = Value;

export type ResolvedAssetKeepsItsRoot = AssertTrue<
  Same<Awaited<ReturnType<QueryEngine['resolveKA']>>, LegacyResolveKAResult>
>;
