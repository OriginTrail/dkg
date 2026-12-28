// @vitest-environment happy-dom
// The Working Memory list of MemoryLayerView: a share that the node is still completing shows as
// a note, sharing the whole list goes on after a refused asset, and the list is loaded again.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const apiMocks = vi.hoisted(() => ({ listAssertions: vi.fn(), promoteAssertion: vi.fn() }));
vi.mock('../src/ui/api.js', async (orig) => ({ ...(await orig<typeof import('../src/ui/api.js')>()), ...apiMocks }));
vi.mock('../src/ui/hooks/useNodeEvents.js', () => ({ useMemoryGraphEvents: () => {}, useNodeEvents: () => {} }));

const { HttpError } = await import('../src/ui/http.js');
const { AssertionList } = await import('../src/ui/views/MemoryLayerView.js');

const running = () => new HttpError(503, 'store is busy', { recoveryState: 'pending' });
const onPromoted = vi.fn();
let root: Root;
let container: HTMLElement;

async function flush() { for (let i = 0; i < 10; i++) await act(async () => { await Promise.resolve(); }); }
async function click(selector: string) {
  await act(async () => { (container.querySelector(selector) as HTMLButtonElement).click(); });
  await flush();
  const shown = container.querySelector('.v10-promote-result');
  return { text: shown?.textContent, classes: [...(shown?.classList ?? [])].slice(1) };
}
const ROW = '.v10-btn-promote';
const ALL = '.v10-btn-promote-all';

beforeEach(async () => {
  vi.clearAllMocks();
  apiMocks.promoteAssertion.mockReset();
  apiMocks.listAssertions.mockResolvedValue([{ name: 'alpha', graphUri: 'g-a', subGraph: 'drafts' }, { name: 'beta', graphUri: 'g-b' }]);
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await act(async () => { root.render(React.createElement(AssertionList, { contextGraphId: 'cg', onPromoted })); });
  await flush();
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

describe('MemoryLayerView share list', () => {
  it('shows what came of one share', async () => {
    apiMocks.promoteAssertion.mockResolvedValueOnce({ promotedCount: 2 });
    expect(await click(ROW)).toEqual({ classes: ['success'], text: expect.stringMatching(/\(2 triples\)\. \(in drafts\)$/) });
    apiMocks.promoteAssertion.mockResolvedValueOnce({ promotedCount: 0 });
    expect(await click(ROW)).toMatchObject({ classes: ['info'] });
    apiMocks.promoteAssertion.mockRejectedValueOnce(running());
    expect(await click(ROW)).toEqual({ classes: ['info'], text: expect.stringContaining('alpha is still being shared') });
    apiMocks.promoteAssertion.mockRejectedValueOnce(new Error('disk full'));
    expect(await click(ROW)).toEqual({ classes: ['error'], text: 'disk full' });
  });

  it('shares the rest of the list after a share that is still running, and loads the list again', async () => {
    apiMocks.promoteAssertion.mockRejectedValueOnce(running()).mockResolvedValueOnce({ promotedCount: 2 });
    apiMocks.listAssertions.mockClear();
    expect(await click(ALL)).toEqual({ classes: ['info'], text: expect.stringMatching(/^Shared 1 complete Knowledge Asset.* Still being shared: alpha in drafts\./) });
    expect(apiMocks.promoteAssertion.mock.calls.map((call) => call[1])).toEqual(['alpha', 'beta']);
    expect(apiMocks.listAssertions).toHaveBeenCalled();
    expect(onPromoted).toHaveBeenCalledTimes(1);
  });

  it('marks a list of which a part failed as a warning', async () => {
    apiMocks.promoteAssertion.mockRejectedValueOnce(new Error('disk full')).mockResolvedValueOnce({ promotedCount: 2 });
    expect(await click(ALL)).toMatchObject({ classes: ['info', 'ds-text-warning'] });
  });
});
