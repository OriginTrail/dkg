// SPDX-License-Identifier: Apache-2.0
/** Offer a receipt hint only once the executor's detached ownership is registered.
 * An inline completion wins over any later acceptance or confirmation callback. */
export function receiptHandoff(hint?: (confirmation: { txHash: string }) => void) {
  type Confirmation = { txHash: string };
  let state: 'pending' | 'inline' | 'detached' = 'pending';
  let early: Confirmation | undefined;
  let ready!: () => void;
  const accepted = new Promise<void>(resolve => { ready = resolve; });
  return {
    accepted: ready,
    confirmed(confirmation: Confirmation) {
      if (!hint) return;
      if (state === 'pending') early = confirmation;
      if (state === 'detached') hint(confirmation);
    },
    async finish<T>(execution: Promise<T>, register: () => void) {
      try {
        const result = await Promise.race([
          execution.then(value => ({ kind: 'settled' as const, value })),
          accepted.then(() => ({ kind: 'detach' as const })),
        ]);
        if (result.kind === 'detach') {
          register();
          state = 'detached';
          if (early) hint?.(early);
        }
        return result;
      } finally {
        if (state === 'pending') state = 'inline';
        early = undefined;
      }
    },
  };
}
