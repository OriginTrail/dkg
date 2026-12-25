/**
 * Which converter the registry gives for a content type.
 *
 * Real files through the real converter are in `test-live/document-conversion.test.ts`,
 * and a node without it is in `extraction-markitdown.test.ts`.
 */
import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import {
  ExtractionPipelineRegistry,
  type ExtractionPipeline,
  type ExtractionInput,
  type ConverterOutput,
} from '@origintrail-official/dkg-core';
import { MarkItDownConverter } from '../src/extraction/index.js';

describe('ExtractionPipelineRegistry with the document converter', () => {
  it('registers MarkItDownConverter and resolves content types', () => {
    const registry = new ExtractionPipelineRegistry();
    const converter = new MarkItDownConverter();
    registry.register(converter);

    expect(registry.has('application/pdf')).toBe(true);
    expect(registry.has('text/csv')).toBe(true);
    expect(registry.has('text/html')).toBe(true);
    expect(registry.has('text/plain')).toBe(false);
    expect(registry.get('application/pdf')).toBe(converter);
  });

  it('reports all available content types after MarkItDown registration', () => {
    const registry = new ExtractionPipelineRegistry();
    registry.register(new MarkItDownConverter());

    const types = registry.availableContentTypes();
    expect(types.length).toBeGreaterThanOrEqual(6);
    expect(types).toContain('application/pdf');
    expect(types).toContain('application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  });

  it('supports multiple pipelines: custom markdown + MarkItDown', () => {
    const registry = new ExtractionPipelineRegistry();

    const customMdPipeline: ExtractionPipeline = {
      contentTypes: ['text/markdown'],
      async extract(input: ExtractionInput): Promise<ConverterOutput> {
        const md = await readFile(input.filePath, 'utf-8');
        return { mdIntermediate: md };
      },
    };

    registry.register(customMdPipeline);
    registry.register(new MarkItDownConverter());

    expect(registry.get('text/markdown')).toBe(customMdPipeline);
    expect(registry.get('application/pdf')).toBeInstanceOf(MarkItDownConverter);
  });

  it('returns undefined for unregistered content type', () => {
    const registry = new ExtractionPipelineRegistry();
    registry.register(new MarkItDownConverter());

    const pipeline = registry.get('application/octet-stream');
    expect(pipeline).toBeUndefined();
  });
});
