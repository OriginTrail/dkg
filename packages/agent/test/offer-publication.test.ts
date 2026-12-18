// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { withOfferPublication } from '../src/internal/offer-publication.js';

it('keeps a seller out until all existing direct submissions settle, including a failure', async () => {
  const store = {};
  const stage = vi.fn(async () => 'staged');
  const seller = (name = 'offer') => withOfferPublication(store, 'graph', name, { seller: Symbol() }, stage);
  let release!: () => void;
  const pending = withOfferPublication(store, 'graph', 'offer', { direct: true },
    () => new Promise<void>(resolve => { release = resolve; }));
  await expect(withOfferPublication(store, 'graph', 'offer', { direct: true }, async () => {
    throw new Error('submit failed');
  })).rejects.toThrow('submit failed');
  await expect(seller()).rejects.toMatchObject({ code: 'ASSERTION_PUBLICATION_IN_PROGRESS' });
  expect(stage).not.toHaveBeenCalled();
  expect(await seller('other')).toBe('staged');
  release();
  await pending;
  expect(await seller()).toBe('staged');
});

it('only lets the current seller submit its promoted share', async () => {
  const store = {};
  const submit = (owner?: symbol) => withOfferPublication(store, 'graph', 'offer',
    { direct: true, owner }, async () => 'submitted');
  const current = Symbol();
  await withOfferPublication(store, 'graph', 'offer', { seller: current }, async () => {
    await expect(submit(Symbol())).rejects.toMatchObject({ code: 'ASSERTION_PUBLICATION_IN_PROGRESS' });
    expect(await submit(current)).toBe('submitted');
  });
  expect(await submit()).toBe('submitted');
});
