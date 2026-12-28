import { describe, expect, it, vi } from 'vitest';
import { buildMemoryTurnIdentity, memoryTurnToQuads, writeMemoryTurnAssertion } from '../src/daemon/memory-turn.js';
import { extractFromMarkdown } from '../src/extraction/index.js';

const input = { contextGraphId: 'cg', subGraphName: 'notes', sessionUri: 'urn:session:a', effectiveTurnId: 'turn-1', fileHash: 'abc123', agentAddress: '0xaa' };

describe('memory-turn WM lifecycle', () => {
  it('preserves stable retries while keeping sessions, graphs, content and agents distinct', () => {
    const original = buildMemoryTurnIdentity(input);
    expect(buildMemoryTurnIdentity({ ...input })).toEqual(original);
    const variants = [
      { contextGraphId: 'other' }, { subGraphName: 'other' }, { sessionUri: 'urn:session:b' },
      { effectiveTurnId: 'turn-2' }, { fileHash: 'different' }, { agentAddress: '0xbb' },
    ];
    const names = variants.map(change => buildMemoryTurnIdentity({ ...input, ...change }).assertionName);
    expect(new Set([original.assertionName, ...names]).size).toBe(variants.length + 1);
  });

  it('writes unscoped content through create then write in the same authenticated lane', async () => {
    const identity = buildMemoryTurnIdentity(input);
    const markdown = '# A turn'; const agentDid = 'did:dkg:agent:peer';
    const quads = memoryTurnToQuads({ ...identity, markdown, effectiveTurnId: input.effectiveTurnId,
      agentDid, now: '2026-12-11T00:00:00.000Z', sessionUri: input.sessionUri,
      extractResult: extractFromMarkdown({ markdown, agentDid, documentIri: identity.turnUri, sourceFileIri: 'urn:dkg:file:abc123' }),
      semanticTriples: [{ subject: 'urn:s', predicate: 'urn:p', object: '"fact"' }],
    });
    expect(quads.every(quad => quad.graph === '')).toBe(true);
    expect(quads).toContainEqual({ subject: input.sessionUri, predicate: 'http://schema.org/hasPart', object: identity.turnUri, graph: '' });
    const calls: string[] = [];
    const assertion = {
      create: vi.fn(async () => { calls.push('create'); return 'wm-graph'; }),
      write: vi.fn(async () => { calls.push('write'); return 0; }),
      finalize: vi.fn(), share: vi.fn(),
    };
    expect(await writeMemoryTurnAssertion(assertion as any, { ...input, ...identity, quads })).toBe('wm-graph');
    expect(calls).toEqual(['create', 'write']);
    const options = { subGraphName: 'notes', agentAddress: '0xaa' };
    expect(assertion.create).toHaveBeenCalledWith('cg', identity.assertionName, options);
    expect(assertion.write).toHaveBeenCalledWith('cg', identity.assertionName, quads, options);
    expect(assertion.finalize).not.toHaveBeenCalled(); expect(assertion.share).not.toHaveBeenCalled();
  });
});
