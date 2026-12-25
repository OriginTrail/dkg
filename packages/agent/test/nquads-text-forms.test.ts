// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { NQUADS_TEXT_FORMS } from '../../../scripts/testing/nquads-text-forms.js';
import { parseNQuads } from '../src/dkg-agent-utils.js';
import { parseAndFilterNQuads } from '../src/sync-verify-worker-impl.js';

const GRAPH = 'did:dkg:context-graph:text-forms';

describe.each([
  ['the agent', parseNQuads],
  ['the sync worker', (text: string) => parseAndFilterNQuads(text, GRAPH, 'text-forms').quads],
])('received N-Quads in %s', (_reader, read) => {
  it.each(NQUADS_TEXT_FORMS)('reads a text with %s to its end, and the graph after it', (_label, object) => {
    expect(read(`<urn:s> <urn:p> ${object} <${GRAPH}> .\n<urn:s> <urn:p2> "next" <${GRAPH}> .`)).toEqual([
      { subject: 'urn:s', predicate: 'urn:p', object, graph: GRAPH },
      { subject: 'urn:s', predicate: 'urn:p2', object: '"next"', graph: GRAPH },
    ]);
  });
});
