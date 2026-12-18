import { withKeyedLocks } from '@origintrail-official/dkg-publisher';
// Shared implementation markers for direct and queued VM updates.
export const INTERNAL_ROOTLESS_UPDATE_ORIGIN = Symbol('dkg-agent:internal-rootless-update-origin');

export const INTERNAL_QUEUED_UPDATE_OPERATION = Symbol('dkg-agent:internal-queued-update-operation');

export const INTERNAL_PINNED_UPDATE = Symbol('pinned update');
export interface PinnedUpdateOwner { update: symbol; swm: symbol }

const updates = new Map<string, Promise<void>>();
const active = new Map<symbol, string>();

/** Direct and pinned updates both take the KA lock before SWM. Only the
 * signed workflow can pass its active ownership into the nested update. */
export function withRootlessUpdateLock<T>(
  graph: string, id: bigint, owner: symbol | undefined, run: (owner: symbol) => Promise<T>,
): Promise<T> {
  const key = `${graph}\0${id}`;
  if (owner && active.get(owner) === key) return run(owner);
  return withKeyedLocks(updates, [key], async () => {
    const token = Symbol('KA update');
    active.set(token, key);
    try { return await run(token); }
    finally { active.delete(token); }
  });
}
