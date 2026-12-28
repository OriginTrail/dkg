import { it, expect, vi } from 'vitest';
import { receiptHandoff } from '../src/receipt-handoff.js';

it.each(['early', 'late'])('registers ownership before a %s confirmation hint', async when => {
  const events: string[] = [];
  const handoff = receiptHandoff(({ txHash }) => events.push(txHash));
  const finish = handoff.finish(new Promise<void>(() => {}), () => events.push('registered'));
  if (when === 'early') handoff.confirmed({ txHash: 'seen' });
  handoff.accepted();
  expect((await finish).kind).toBe('detach');
  if (when === 'late') handoff.confirmed({ txHash: 'seen' });
  expect(events).toEqual(['registered', 'seen']);
});

it('keeps an inline completion inline after a late acceptance', async () => {
  const hint = vi.fn();
  const register = vi.fn();
  const handoff = receiptHandoff(hint);
  handoff.confirmed({ txHash: 'seen' });
  expect(await handoff.finish(Promise.resolve(10), register)).toEqual({ kind: 'settled', value: 10 });
  handoff.accepted();
  handoff.confirmed({ txHash: 'late' });
  expect(register).not.toHaveBeenCalled();
  expect(hint).not.toHaveBeenCalled();
});
