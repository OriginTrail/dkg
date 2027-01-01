// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { BlazegraphStore } from '../src/adapters/blazegraph.js';
import { authorCommitInput } from './rfc64-author-commit-cas-harness.js';

const lossy = '"--02-29"^^<http://www.w3.org/2001/XMLSchema#gMonthDay>';
const graph = 'urn:data', subject = 'urn:thing', meta = 'urn:metadata';
const row = (g: string, object = lossy) => ({ graph: g, subject, predicate: 'urn:p', object });
const asset = (id: string, part = '') => ({
  graphUri: graph + id, graphQuads: [row(graph + id, part === 'data' ? lossy : '"safe"')],
  metadataSubject: subject + id, metaGraphUri: meta,
  metadataQuads: [{ ...row(meta, part === 'meta' ? lossy : '"safe"'), subject: subject + id }],
});
const writes = {
  graph: (s: BlazegraphStore) => s.replaceGraph(graph, [row(graph)]),
  subject: (s: BlazegraphStore) => s.replaceSubject(graph, subject, [row(graph)]),
  replacement: (s: BlazegraphStore) => s.replaceSubjectAndInsert(graph, subject, [row(graph)], []),
  insertion: (s: BlazegraphStore) => s.replaceSubjectAndInsert(graph, subject, [], [{ ...row(graph), subject: 'urn:other' }]),
  data: (s: BlazegraphStore) => s.replaceGraphAndSubject(graph, [row(graph)], meta, subject, []),
  metadata: (s: BlazegraphStore) => s.replaceGraphAndSubject(graph, [], meta, subject, [row(meta)]),
  laterData: (s: BlazegraphStore) => s.replaceAssetGroup([asset('1'), asset('2', 'data')]),
  laterMeta: (s: BlazegraphStore) => s.replaceAssetGroup([asset('1'), asset('2', 'meta')]),
  projection: (s: BlazegraphStore) => {
    const input = authorCommitInput();
    return s.rfc64AuthorCommitCasV1({ ...input,
      sharedProjectionQuads: input.sharedProjectionQuads.map(q => ({ ...q, object: lossy })) });
  },
};
it.each(Object.entries(writes))('rejects a lossy %s before transport', async (_name, write) => {
  const transport = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected request'));
  const store = new BlazegraphStore('http://127.0.0.1:1/sparql');
  try {
    await expect(write(store)).rejects.toThrow(RangeError);
    expect(transport).not.toHaveBeenCalled();
  } finally {
    transport.mockRestore();
    await store.close();
  }
});
