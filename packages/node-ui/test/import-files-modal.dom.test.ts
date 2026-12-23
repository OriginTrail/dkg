// @vitest-environment happy-dom
// What the import dialog says about files the node stored without reading them.
import React, { act } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const importFile = vi.hoisted(() => vi.fn());
vi.mock('../src/ui/api.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../src/ui/api.js')>()), importFile }));

import { ImportFilesModal } from '../src/ui/components/Modals/ImportFilesModal.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
  importFile.mockReset();
});

const skipped = (detectedContentType: string) => ({ detectedContentType, extraction: { status: 'skipped', tripleCount: 0, pipelineUsed: null } });

/** Import one file per answer of the node, and read the dialog afterwards. */
async function importing(...answers: { name: string; answer: unknown }[]) {
  for (const { answer } of answers) {
    if (answer instanceof Error) importFile.mockRejectedValueOnce(answer);
    else importFile.mockResolvedValueOnce(answer);
  }
  root = createRoot(document.body.appendChild(document.createElement('div')));
  act(() => root!.render(React.createElement(ImportFilesModal, { open: true, onClose: () => {}, contextGraphId: 'cg' })));
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', { configurable: true, value: answers.map(({ name }) => new File(['x'], name)) });
  act(() => { input.dispatchEvent(new Event('change', { bubbles: true })); });
  const start = [...document.querySelectorAll('button')].find((b) => b.textContent!.startsWith('Start Import'))!;
  await act(async () => { start.click(); });
  return {
    result: document.querySelector('[data-testid="import-result"]')!.textContent,
    note: document.querySelector('[data-testid="import-no-converter"]')?.textContent ?? '',
  };
}

/** Every type the node reads with its converter, from the node's own list. */
const converted = [...readFileSync(resolve(__dirname, '../../cli/src/extraction/markitdown-converter.ts'), 'utf8')
  .match(/MARKITDOWN_CONTENT_TYPES = \[([^\]]+)\]/)![1]!.matchAll(/'([^']+)'/g)].map((type) => type[1]!);

describe('import dialog, files stored without extraction', () => {
  it.each(converted)('says that the node has no document converter and how to add one: %s', async (type) => {
    const { result, note } = await importing({ name: 'report', answer: skipped(type) });
    expect(result).toBe('Stored 1 file as source, but took no text from it.');
    expect(note).toMatch(/^This node has no document converter\./);
    expect(note).toContain("To add one, install markitdown with its pdf, docx, pptx and xlsx extras on the node's PATH, restart the node and import the file again. The copy without text stays in Working Memory.");
    expect(document.body.textContent).not.toContain('coming soon');
  });

  it('says nothing about a converter once a PDF was read', async () => {
    const { result, note } = await importing({
      name: 'report.pdf', answer: { detectedContentType: 'application/pdf', extraction: { status: 'completed', tripleCount: 3 } },
    });
    expect(result).toBe('Imported 1 file. Extracted 3 triples (facts) into Working Memory.');
    expect(note).toBe('');
  });

  it('does not send anyone to a converter for a type it does not read', async () => {
    const { result, note } = await importing({ name: 'data.json', answer: skipped('application/json') });
    expect(result).toBe('Stored 1 file as source, but took no text from it.');
    expect(note).toBe('');
  });

  it('explains the converter once, also beside files that were read or failed', async () => {
    const { result, note } = await importing(
      { name: 'notes.md', answer: { detectedContentType: 'text/markdown', extraction: { status: 'completed', tripleCount: 3 } } },
      { name: 'a.pdf', answer: skipped('application/pdf') },
      { name: 'b.pdf', answer: skipped('application/pdf') },
      { name: 'c.pdf', answer: new Error('Upload failed') },
    );
    expect(result).toBe('1 file imported, 2 stored without extraction, 1 failed. 3 triples extracted.');
    expect(note).toContain('import the files again. The copies without text stay in Working Memory.');
  });
});
