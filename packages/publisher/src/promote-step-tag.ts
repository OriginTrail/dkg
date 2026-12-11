/** Producer-owned metadata for promote failures; original error identity and text stay intact. */
export const PROMOTE_STEP_NAMES = [
  'assertNoUnfinishedBoundShare',
  'ensureSubGraphRegistered',
  'assertGraphScopedLifecycleWritable',
  'knowledgeAssetPrivateQuads',
  'assertionScopedQuads',
  'assertTrustedCatalogTriplesAllowed',
  'encodeWorkspaceGossipPayload',
] as const;

export type PromoteStepName = (typeof PROMOTE_STEP_NAMES)[number];

const PROMOTE_STEP_NAME_SET: ReadonlySet<string> = new Set(PROMOTE_STEP_NAMES);

/**
 * Narrow an arbitrary (possibly caller-influenced) string to a producer-owned
 * stage. Exported so consumers classify against the tuple through one owned
 * predicate instead of rebuilding their own membership set from it.
 */
export function isPromoteStepName(value: string): value is PromoteStepName {
  return PROMOTE_STEP_NAME_SET.has(value);
}

export interface PromoteStepMetadata { readonly promoteStep: PromoteStepName }

// Frozen errors cannot accept a field. Retain their identity too, without wrapping
// typed storage/curator failures or changing their retry classification.
const frozenSteps = new WeakMap<object, PromoteStepName>();

export function getPromoteStep(err: unknown): PromoteStepName | undefined {
  if (err === null || (typeof err !== 'object' && typeof err !== 'function')) return undefined;
  const frozen = frozenSteps.get(err);
  if (frozen !== undefined) return frozen;
  try {
    const step = Reflect.get(err, 'promoteStep');
    return typeof step === 'string' && isPromoteStepName(step) ? step : undefined;
  } catch { return undefined; }
}

/** Innermost stage wins. A primitive rejection is wrapped once, with its cause. */
export function tagPromoteError(step: PromoteStepName, err: unknown): unknown {
  const error = err !== null && (typeof err === 'object' || typeof err === 'function')
    ? err : new Error(String(err), { cause: err });
  if (getPromoteStep(error) !== undefined) return error;
  try { Object.defineProperty(error, 'promoteStep', { value: step }); }
  catch { frozenSteps.set(error, step); }
  return error;
}

/** Run a preparation step; never retry, swallow, or change the original failure. */
export async function tagPromoteStep<T>(step: PromoteStepName, op: () => Promise<T>): Promise<T> {
  try { return await op(); }
  catch (err) { throw tagPromoteError(step, err); }
}
