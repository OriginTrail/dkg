// @vitest-environment happy-dom

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchOperationsWithPhases, fetchNodeLog } = vi.hoisted(() => ({
  fetchOperationsWithPhases: vi.fn(),
  fetchNodeLog: vi.fn(),
}));
vi.mock('../src/ui/api-wrapper.js', () => ({ api: { fetchOperationsWithPhases, fetchNodeLog } }));

import { PanelBottom } from '../src/ui/components/Shell/PanelBottom.js';
import { HttpError, OPERATOR_ONLY_MESSAGE } from '../src/ui/http.js';
import { useLayoutStore } from '../src/ui/stores/layout.js';

const NO_ACTIVITY = 'No publish, update, or verify activity in the last 6 hours.';
const ACTIVITY_NOT_LOADED = 'Couldn’t load activity.';
const ACTIVITY_NOT_REFRESHED = 'Couldn’t refresh activity. Showing what was last loaded.';
const LOG_NOT_LOADED = 'Couldn’t load the node log.';
const LOG_NOT_REFRESHED = 'Couldn’t refresh the node log. Showing what was last loaded.';

const row = {
  operation_id: 'op-1', operation_name: 'publish', status: 'success',
  started_at: 1_700_000_000_000, duration_ms: 12, tx_hash: `0x${'cd'.repeat(32)}`, phases: [],
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  fetchOperationsWithPhases.mockReset();
  fetchNodeLog.mockReset().mockResolvedValue({ lines: [] });
  useLayoutStore.setState({ bottomCollapsed: false, bottomMaximised: false });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const text = () => host.textContent ?? '';
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
// A mounted view asks at once: give its first answer a turn to land.
async function render() {
  await act(async () => root.render(React.createElement(PanelBottom)));
  await wait(0);
}
async function click(label: string) {
  const button = [...host.querySelectorAll('button')].find((b) => b.textContent === label);
  if (!button) throw new Error(`no "${label}" button in: ${text()}`);
  await act(async () => button.click());
  await wait(0);
}

describe('the bottom panel when a request fails', () => {
  it('says the activity couldn’t be loaded, not that there was none, until a refresh succeeds', async () => {
    fetchOperationsWithPhases.mockRejectedValue(new Error('HTTP 500'));
    await render();
    await click('Transactions');

    expect(text()).toContain(ACTIVITY_NOT_LOADED);
    expect(text()).not.toContain(NO_ACTIVITY);

    fetchOperationsWithPhases.mockResolvedValue({ operations: [] });
    await click('Retry');

    expect(text()).toContain(NO_ACTIVITY);
    expect(text()).not.toContain(ACTIVITY_NOT_LOADED);
  });

  it('keeps the activity rows while a later refresh fails', async () => {
    fetchOperationsWithPhases.mockResolvedValue({ operations: [row] });
    await render();
    await click('Transactions');
    expect(text()).toContain('0xcdcdcdcd…');

    fetchOperationsWithPhases.mockRejectedValue(new Error('HTTP 500'));
    await wait(10_000);

    expect(text()).toContain('0xcdcdcdcd…');
    expect(text()).toContain(ACTIVITY_NOT_REFRESHED);

    fetchOperationsWithPhases.mockResolvedValue({ operations: [row] });
    await wait(10_000);

    expect(text()).toContain('0xcdcdcdcd…');
    expect(text()).not.toContain(ACTIVITY_NOT_REFRESHED);
  });

  it('says that only the operator sees the node log and the activity, without a Retry', async () => {
    fetchNodeLog.mockRejectedValue(new HttpError(403, 'refused'));
    fetchOperationsWithPhases.mockRejectedValue(new HttpError(403, 'refused'));
    await render();
    for (const [tab, notLoaded] of [['Node log', LOG_NOT_LOADED], ['Transactions', ACTIVITY_NOT_LOADED]]) {
      await click(tab);
      expect(text()).toContain(OPERATOR_ONLY_MESSAGE);
      expect(text()).not.toContain(notLoaded);
      expect(text()).not.toContain('Retry');
    }

    fetchOperationsWithPhases.mockResolvedValue({ operations: [] });
    await wait(10_000);
    expect(text()).toContain(NO_ACTIVITY);
  });

  it('does the same for the node log', async () => {
    fetchNodeLog.mockRejectedValue(new Error('HTTP 500'));
    await render();

    expect(text()).toContain(LOG_NOT_LOADED);
    expect(text()).not.toContain('No log output');

    fetchNodeLog.mockResolvedValue({ lines: [] });
    await wait(3_000);
    expect(text()).toContain('No log output');
    expect(text()).not.toContain(LOG_NOT_LOADED);

    fetchNodeLog.mockResolvedValue({ lines: ['node started'] });
    await wait(3_000);
    fetchNodeLog.mockRejectedValue(new Error('HTTP 500'));
    await wait(3_000);

    expect(text()).toContain('node started');
    expect(text()).toContain(LOG_NOT_REFRESHED);
  });
});
