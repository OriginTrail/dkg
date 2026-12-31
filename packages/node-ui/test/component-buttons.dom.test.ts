// @vitest-environment happy-dom
// Small buttons across the node UI do what they say: copy, remove, reveal, expand, collapse and open.
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProgramExecutionTrace } from '@origintrail-official/dkg-graph-computer';
import type { EntityOnChainReceipt } from '../src/ui/hooks/useEntityOnChainReceipt.js';

const graph = vi.hoisted(() => ({
  selectedNode: null as { id: string; label?: string } | null,
  receipt: null as EntityOnChainReceipt | null,
}));
vi.mock('@origintrail-official/dkg-graph-viz/react', () => ({ useRdfGraph: () => ({ selectedNode: graph.selectedNode }) }));
vi.mock('../src/ui/hooks/useEntityOnChainReceipt.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/ui/hooks/useEntityOnChainReceipt.js')>()),
  useEntityOnChainReceipt: () => graph.receipt,
}));

import { OnChainProvenanceCard } from '../src/ui/components/OnChainProvenanceCard.js';
import { ImportFilesModal } from '../src/ui/components/Modals/ImportFilesModal.js';
import { JsonViewer } from '../src/ui/components/common/JsonViewer.js';
import ExecutionTrace from '../src/ui/components/Programs/ExecutionTrace.js';
import { ErrorCard } from '../src/ui/marketplace/shared.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
function render(el: React.ReactElement): HTMLElement {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(el));
  return container;
}
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  delete (navigator as { clipboard?: unknown }).clipboard;
  vi.restoreAllMocks();
});

const button = (scope: ParentNode, text: string) => [...scope.querySelectorAll('button')].find((b) => b.textContent === text);
function press(el: Element | null | undefined): void {
  expect(el).toBeTruthy();
  act(() => { (el as HTMLElement).click(); });
}

describe('on-chain provenance card', () => {
  it('copies each identifier of a verified entity', () => {
    const writeText = vi.fn(async (_text: string) => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    graph.selectedNode = { id: 'urn:example:entity', label: 'Example entity' };
    const receipt: EntityOnChainReceipt = {
      status: 'verified',
      ual: 'did:dkg:example/0x00000000000000000000000000000000000000aa/7',
      txHash: `0x${'ab'.repeat(32)}`,
      blockNumber: '42',
      kaId: '1234567890123456789',
      author: `0x${'12'.repeat(20)}`,
      finalizedAt: null,
      agent: null,
    };
    graph.receipt = receipt;
    const card = render(React.createElement(OnChainProvenanceCard, { contextGraphId: 'cg' }));
    for (const label of ['Copy UAL', 'Copy transaction hash', 'Copy Knowledge Asset ID', 'Copy author address']) {
      press(card.querySelector(`[aria-label="${label}"]`));
    }
    expect(writeText.mock.calls.map(([text]) => text)).toEqual([receipt.ual, receipt.txHash, receipt.kaId, receipt.author]);
  });
});

describe('import file list', () => {
  it('removes a queued file', () => {
    render(React.createElement(ImportFilesModal, { open: true, onClose: () => {}, contextGraphId: 'cg' }));
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, 'files', { configurable: true, value: [new File(['# Notes'], 'notes.md', { type: 'text/markdown' })] });
    act(() => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(document.body.textContent).toContain('notes.md');
    press(document.querySelector('[aria-label="Remove"]'));
    expect(document.body.textContent).not.toContain('notes.md');
  });
});

describe('JSON viewer', () => {
  it('expands and collapses the whole tree', () => {
    const viewer = render(React.createElement(JsonViewer, { value: { outer: { inner: { leaf: 'deep value' } } } }));
    expect(viewer.textContent).not.toContain('deep value');
    press(button(viewer, 'Expand all'));
    expect(viewer.textContent).toContain('deep value');
    press(button(viewer, 'Collapse all'));
    expect(viewer.textContent).not.toContain('deep value');
  });
});

describe('execution trace', () => {
  it('opens a child execution in the trace layer', () => {
    const onExecution = vi.fn();
    const trace: ProgramExecutionTrace = {
      version: 1, executionIri: 'urn:sr:execution:parent', startedAt: '2026-11-30T12:00:00Z', durationMs: 30, status: 'succeeded',
      calls: [{ id: '1', kind: 'program', target: 'urn:child', startedAt: '2026-11-30T12:00:00Z', durationMs: 20, status: 'succeeded', executionIri: 'urn:sr:execution:child' }],
    };
    const view = render(React.createElement(ExecutionTrace, { trace, layer: 'swm', onExecution }));
    press(button(view, 'Open child execution'));
    expect(onExecution).toHaveBeenCalledWith('urn:sr:execution:child', 'swm');
  });
});

describe('marketplace error card', () => {
  it('reveals and hides the error detail', () => {
    const card = render(React.createElement(ErrorCard, { err: new Error('socket hang up') }));
    const toggle = card.querySelector('[aria-expanded]');
    expect(toggle?.getAttribute('aria-expanded')).toBe('false');
    expect(card.textContent).not.toContain('socket hang up');
    press(toggle);
    expect(toggle?.getAttribute('aria-expanded')).toBe('true');
    expect(card.textContent).toContain('socket hang up');
    press(toggle);
    expect(card.textContent).not.toContain('socket hang up');
  });
});
