import { describe, it, expect } from 'vitest';
import { buildEpcisPageQuery, buildEpcisQuery, escapeSparql, normalizeBizStep, normalizeGs1Vocabulary } from '../src/query-builder.js';

const CONTEXT_GRAPH_ID = 'test-cg';
const DATA_GRAPH = `did:dkg:context-graph:${CONTEXT_GRAPH_ID}`;
const META_GRAPH = `${DATA_GRAPH}/_meta`;
const SHARED_MEMORY_GRAPH = `${DATA_GRAPH}/_shared_memory`;
const PRIVATE_GRAPH = `${DATA_GRAPH}/_private`;

describe('buildEpcisQuery', () => {
  it('generates SPARQL with explicit GRAPH for a single EPC filter', () => {
    const sparql = buildEpcisQuery({ epc: 'urn:epc:id:sgtin:4012345.011111.1001' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain(`GRAPH <${DATA_GRAPH}>`);
    expect(sparql).not.toContain('GRAPH ?');
    expect(sparql).toContain('urn:epc:id:sgtin:4012345.011111.1001');
    expect(sparql).toContain(`GRAPH <${META_GRAPH}>`);
    expect(sparql).toContain('dkg:rootEntity');
    expect(sparql).toContain('dkg:partOf');
    expect(sparql).toMatch(/GROUP BY.*\?event/);
  });

  it('filters by bizStep with shorthand normalization', () => {
    const sparql = buildEpcisQuery({ bizStep: 'assembling' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('VALUES ?_epcis_bizStep_value { <https://gs1.github.io/EPCIS/bizStep> <https://ref.gs1.org/epcis/bizStep> }');
    expect(sparql).toContain('https://ref.gs1.org/cbv/BizStep-assembling');
    // When bizStep is filtered, it should NOT be OPTIONAL
    expect(sparql).not.toMatch(/OPTIONAL.*bizStep/);
  });

  it('filters by bizStep with full URI', () => {
    const sparql = buildEpcisQuery({ bizStep: 'https://ref.gs1.org/cbv/BizStep-receiving' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('https://ref.gs1.org/cbv/BizStep-receiving');
  });

  it('filters by bizLocation', () => {
    const sparql = buildEpcisQuery({ bizLocation: 'urn:epc:id:sgln:4012345.00001.0' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('?event ?_epcis_bizLocation_value <urn:epc:id:sgln:4012345.00001.0>');
  });

  it('filters by date range (from and to) with strict < for to', () => {
    const sparql = buildEpcisQuery(
      { from: '2024-01-01T00:00:00Z', to: '2024-12-31T23:59:59Z', epc: 'urn:test' },
      CONTEXT_GRAPH_ID,
    );

    expect(sparql).toContain('BIND(STR(?_eventTime_term) AS ?eventTime)');
    expect(sparql).toContain('xsd:dateTime("2024-01-01T00:00:00Z")');
    expect(sparql).toContain('xsd:dateTime("2024-12-31T23:59:59Z")');
    expect(sparql).toContain('>=');
    // LT_eventTime per EPCIS 2.0 standard: strict less-than
    expect(sparql).toMatch(/< xsd:dateTime\("2024-12-31/);
    expect(sparql).not.toMatch(/<= xsd:dateTime\("2024-12-31/);
  });

  it('filters by from date only', () => {
    const sparql = buildEpcisQuery({ from: '2024-06-01T00:00:00Z', epc: 'urn:test' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('>=');
    expect(sparql).toContain('2024-06-01T00:00:00Z');
    expect(sparql).not.toContain('<=');
  });

  it('filters by to date only with strict <', () => {
    const sparql = buildEpcisQuery({ to: '2024-06-01T00:00:00Z', epc: 'urn:test' }, CONTEXT_GRAPH_ID);

    expect(sparql).toMatch(/< xsd:dateTime\("2024-06-01/);
    expect(sparql).not.toMatch(/<= xsd:dateTime\("2024-06-01/);
    expect(sparql).not.toContain('>=');
  });

  it('filters by parentID', () => {
    const sparql = buildEpcisQuery({ parentID: 'urn:epc:id:sscc:4012345.0000000001' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('VALUES ?_epcis_parentID_value { <https://gs1.github.io/EPCIS/parentID> <https://ref.gs1.org/epcis/parentID> }');
    expect(sparql).toContain('FILTER(STR(?parentID) = "urn:epc:id:sscc:4012345.0000000001")');
  });

  it('filters by childEPC', () => {
    const sparql = buildEpcisQuery({ childEPC: 'urn:epc:id:sgtin:4012345.099999.9001' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('VALUES ?_epcis_childEPCs_filter { <https://gs1.github.io/EPCIS/childEPCs> <https://ref.gs1.org/epcis/childEPCs> }');
    expect(sparql).toContain('FILTER(STR(?_childEPCMatch) = "urn:epc:id:sgtin:4012345.099999.9001")');
  });

  it('filters by inputEPC', () => {
    const sparql = buildEpcisQuery({ inputEPC: 'urn:epc:id:sgtin:4012345.011111.1001' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('VALUES ?_epcis_inputEPCList_filter { <https://gs1.github.io/EPCIS/inputEPCList> <https://ref.gs1.org/epcis/inputEPCList> }');
    expect(sparql).toContain('FILTER(STR(?_inputEPCMatch) = "urn:epc:id:sgtin:4012345.011111.1001")');
  });

  it('filters by outputEPC', () => {
    const sparql = buildEpcisQuery({ outputEPC: 'urn:epc:id:sgtin:4012345.099999.9001' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('VALUES ?_epcis_outputEPCList_filter { <https://gs1.github.io/EPCIS/outputEPCList> <https://ref.gs1.org/epcis/outputEPCList> }');
    expect(sparql).toContain('FILTER(STR(?_outputEPCMatch) = "urn:epc:id:sgtin:4012345.099999.9001")');
  });

  it('epc filter matches epcList + childEPCs via VALUES per EPCIS 2.0 Section 8.2.7.1', () => {
    const sparql = buildEpcisQuery({ epc: 'urn:epc:id:sgtin:4012345.011111.1001' }, CONTEXT_GRAPH_ID);

    // Blazegraph-compat rewrite (#789): the epc filter now uses a
    // VALUES-bound predicate variable instead of an inner UNION so it
    // can safely nest inside the public/private GRAPH union without
    // tripping Blazegraph's nested-UnionNode crash.
    expect(sparql).toContain('VALUES ?_epcPred { <https://gs1.github.io/EPCIS/epcList> <https://ref.gs1.org/epcis/epcList> <https://gs1.github.io/EPCIS/childEPCs> <https://ref.gs1.org/epcis/childEPCs> }');
    expect(sparql).toContain('FILTER(STR(?_epcValue) = "urn:epc:id:sgtin:4012345.011111.1001")');
    // The epc filter must NOT widen to the anyEPC predicate set.
    expect(sparql).not.toContain('VALUES ?_epcPred { <https://gs1.github.io/EPCIS/inputEPCList>');
    expect(sparql).not.toContain('VALUES ?_epcPred { <https://gs1.github.io/EPCIS/parentID>');
  });

  it('anyEPC matches all 5 EPC fields via a single VALUES block', () => {
    const sparql = buildEpcisQuery({ anyEPC: 'urn:epc:id:sgtin:4012345.011111.1001' }, CONTEXT_GRAPH_ID);

    // All five EPC predicates appear in one VALUES set (own variable
    // name so it can't collide with the epc filter's predicate var).
    expect(sparql).toContain(
      'VALUES ?_anyEpcPred { <https://gs1.github.io/EPCIS/epcList> <https://ref.gs1.org/epcis/epcList> <https://gs1.github.io/EPCIS/childEPCs> <https://ref.gs1.org/epcis/childEPCs> <https://gs1.github.io/EPCIS/parentID> <https://ref.gs1.org/epcis/parentID> <https://gs1.github.io/EPCIS/inputEPCList> <https://ref.gs1.org/epcis/inputEPCList> <https://gs1.github.io/EPCIS/outputEPCList> <https://ref.gs1.org/epcis/outputEPCList> }',
    );
    expect(sparql).toContain('FILTER(STR(?_anyEpcValue) = "urn:epc:id:sgtin:4012345.011111.1001")');
    // The EPC predicate fan-out no longer emits any inner UNION
    // keyword; only the outer public/private merge remains (lowercase
    // `union`), so there must be zero uppercase UNION branches.
    expect(sparql.match(/\bUNION\b/g)).toBeNull();
  });

  it('combines multiple filters', () => {
    const sparql = buildEpcisQuery(
      { epc: 'urn:test', bizStep: 'receiving', bizLocation: 'urn:loc:1' },
      CONTEXT_GRAPH_ID,
    );

    // epc now matches epcList + childEPCs via VALUES (no inner UNION).
    expect(sparql).toContain('VALUES ?_epcPred { <https://gs1.github.io/EPCIS/epcList> <https://ref.gs1.org/epcis/epcList> <https://gs1.github.io/EPCIS/childEPCs> <https://ref.gs1.org/epcis/childEPCs> }');
    expect(sparql).toContain('FILTER(STR(?_epcValue) = "urn:test")');
    expect(sparql).toContain('BizStep-receiving');
    expect(sparql).toContain('?event ?_epcis_bizLocation_value <urn:loc:1>');
  });

  it('selects and filters by extension configurationId and shipmentId', () => {
    const sparql = buildEpcisQuery(
      { configurationId: 'CFG-001', shipmentId: 'SHIP-001' },
      CONTEXT_GRAPH_ID,
    );

    expect(sparql).toContain('SELECT ?event ?eventType ?eventTime ?eventTimeZoneOffset ?bizStep ?bizLocation ?disposition ?readPoint ?action ?parentID ?configurationId ?shipmentId ?ual');
    expect(sparql).toContain('?event ?configurationIdPredicate ?configurationId .');
    expect(sparql).toContain('FILTER(REPLACE(STR(?configurationIdPredicate), "^.*[/#]", "") = "configurationId")');
    expect(sparql).toContain('FILTER(STR(?configurationId) = "CFG-001")');
    expect(sparql).toContain('?event ?shipmentIdPredicate ?shipmentId .');
    expect(sparql).toContain('FILTER(REPLACE(STR(?shipmentIdPredicate), "^.*[/#]", "") = "shipmentId")');
    expect(sparql).toContain('FILTER(STR(?shipmentId) = "SHIP-001")');
    expect(sparql).toContain('GROUP BY ?event ?eventType ?eventTime ?eventTimeZoneOffset ?bizStep ?bizLocation ?disposition ?readPoint ?action ?parentID ?configurationId ?shipmentId ?ual');
  });

  it('projects optional eventTimeZoneOffset without changing eventTime ordering', () => {
    const sparql = buildEpcisQuery({ epc: 'urn:test' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('OPTIONAL { VALUES ?_epcis_eventTimeZoneOffset_value { <https://gs1.github.io/EPCIS/eventTimeZoneOffset> <https://ref.gs1.org/epcis/eventTimeZoneOffset> }');
    expect(sparql).toContain('SELECT ?event ?eventType ?eventTime ?eventTimeZoneOffset ?bizStep');
    expect(sparql).toContain('GROUP BY ?event ?eventType ?eventTime ?eventTimeZoneOffset ?bizStep');
    expect(sparql).toContain('ORDER BY DESC(COALESCE(xsd:dateTime(STR(?eventTime)), "0001-01-01T00:00:00Z"^^xsd:dateTime)) ?event');
  });

  it('uses default pagination (limit 100, offset 0)', () => {
    const sparql = buildEpcisQuery({ epc: 'urn:test' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('LIMIT 100');
    expect(sparql).toContain('OFFSET 0');
  });

  it('respects custom pagination', () => {
    const sparql = buildEpcisQuery({ epc: 'urn:test', limit: 50, offset: 200 }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('LIMIT 50');
    expect(sparql).toContain('OFFSET 200');
  });

  it('caps limit at 1000', () => {
    const sparql = buildEpcisQuery({ epc: 'urn:test', limit: 5000 }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('LIMIT 1000');
  });

  it('clamps limit minimum to 1', () => {
    const sparql = buildEpcisQuery({ epc: 'urn:test', limit: 0 }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('LIMIT 1');
  });

  it('clamps negative offset to 0', () => {
    const sparql = buildEpcisQuery({ epc: 'urn:test', offset: -5 }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('OFFSET 0');
  });

  it('includes GROUP_CONCAT for array fields', () => {
    const sparql = buildEpcisQuery({ epc: 'urn:test' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('GROUP_CONCAT(DISTINCT STR(?epc); SEPARATOR=", ") AS ?epcList');
    expect(sparql).toContain('GROUP_CONCAT(DISTINCT STR(?childEPCs); SEPARATOR=", ") AS ?childEPCList');
    expect(sparql).toContain('GROUP_CONCAT(DISTINCT STR(?inputEPCList); SEPARATOR=", ") AS ?inputEPCs');
    expect(sparql).toContain('GROUP_CONCAT(DISTINCT STR(?outputEPCList); SEPARATOR=", ") AS ?outputEPCs');
  });

  it('filters by disposition with shorthand normalization', () => {
    const sparql = buildEpcisQuery({ disposition: 'in_transit' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('BIND(STR(?_disposition_term) AS ?disposition)');
    expect(sparql).toContain('https://ref.gs1.org/cbv/Disp-in_transit');
    // Should NOT be OPTIONAL when filtered
    expect(sparql).not.toMatch(/OPTIONAL\s*\{\s*VALUES \?_epcis_disposition_value/);
  });

  it('filters by disposition with full URI passthrough', () => {
    const sparql = buildEpcisQuery({ disposition: 'https://ref.gs1.org/cbv/Disp-in_progress' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('https://ref.gs1.org/cbv/Disp-in_progress');
  });

  it('filters by readPoint — uses angle bracket URI match', () => {
    const sparql = buildEpcisQuery({ readPoint: 'urn:epc:id:sgln:4012345.00001.0' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('?event ?_epcis_readPoint_value <urn:epc:id:sgln:4012345.00001.0>');
  });

  it('filters by action — moves from OPTIONAL to required WHERE with FILTER', () => {
    const sparql = buildEpcisQuery({ action: 'OBSERVE' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('BIND(STR(?_action_term) AS ?action)');
    expect(sparql).toContain('FILTER(STR(?action) = "OBSERVE")');
    // Should NOT be OPTIONAL when filtered
    expect(sparql).not.toMatch(/OPTIONAL\s*\{\s*VALUES \?_epcis_action_value/);
  });

  it('filters by eventType with full EPCIS URI', () => {
    const sparql = buildEpcisQuery({ eventType: 'ObjectEvent' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('FILTER(?eventType = <https://gs1.github.io/EPCIS/ObjectEvent>)');
  });

  it('combines new filters with existing filters', () => {
    const sparql = buildEpcisQuery(
      { eventType: 'ObjectEvent', action: 'OBSERVE', bizStep: 'shipping', disposition: 'in_transit' },
      CONTEXT_GRAPH_ID,
    );

    expect(sparql).toContain('FILTER(?eventType = <https://gs1.github.io/EPCIS/ObjectEvent>)');
    expect(sparql).toContain('FILTER(STR(?action) = "OBSERVE")');
    expect(sparql).toContain('https://ref.gs1.org/cbv/BizStep-shipping');
    expect(sparql).toContain('https://ref.gs1.org/cbv/Disp-in_transit');
    // None of the filtered fields should be OPTIONAL
    expect(sparql).not.toMatch(/OPTIONAL\s*\{\s*VALUES \?_epcis_action_value/);
    expect(sparql).not.toMatch(/OPTIONAL\s*\{\s*VALUES \?_epcis_disposition_value/);
    expect(sparql).not.toMatch(/OPTIONAL\s*\{\s*VALUES \?_epcis_bizStep_value/);
  });

  it('orders by eventTime descending with secondary sort on ?event for deterministic pagination', () => {
    const sparql = buildEpcisQuery({ epc: 'urn:test' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain('ORDER BY DESC(COALESCE(xsd:dateTime(STR(?eventTime)), "0001-01-01T00:00:00Z"^^xsd:dateTime)) ?event');
  });

  it('uses finalized public partition by default and unions anchored private payloads', () => {
    const sparql = buildEpcisQuery({ epc: 'urn:test' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain(`GRAPH <${DATA_GRAPH}>`);
    expect(sparql).not.toContain(`GRAPH <${SHARED_MEMORY_GRAPH}>`);
    expect(sparql).toContain(`GRAPH <${PRIVATE_GRAPH}>`);
    expect(sparql).toContain('dkg:privateDataAnchor "true"');
    expect(sparql).toMatch(
      new RegExp(
        String.raw`GRAPH <${DATA_GRAPH}> \{[\s\S]*\?event dkg:privateDataAnchor "true"[\s\S]*\}[\s\S]*GRAPH <${PRIVATE_GRAPH}> \{[\s\S]*\?event a \?_rawEventType`,
      ),
    );
  });

  it('uses shared memory public partition when finalized=false', () => {
    const sparql = buildEpcisQuery({ finalized: false, eventType: 'ObjectEvent' }, CONTEXT_GRAPH_ID);

    expect(sparql).toContain(`GRAPH <${SHARED_MEMORY_GRAPH}>`);
    expect(sparql).not.toContain(`GRAPH <${DATA_GRAPH}> {\n    ?event a ?_rawEventType`);
    expect(sparql).toContain(`GRAPH <${PRIVATE_GRAPH}>`);
    expect(sparql).toContain('FILTER(?eventType = <https://gs1.github.io/EPCIS/ObjectEvent>)');
  });

  it('uses core URI helpers for sub-graph public, shared memory, meta, and private graphs', () => {
    const finalizedSparql = buildEpcisQuery({ subGraphName: 'supply-chain' }, CONTEXT_GRAPH_ID);
    const swmSparql = buildEpcisQuery({ finalized: false, subGraphName: 'supply-chain' }, CONTEXT_GRAPH_ID);

    // Finalized sub-graph URI is `<cg>/<sub>` (no `/context/` segment) —
    // matches `packages/agent/src/finalization-handler.ts:358-362`, which
    // is where the publisher actually writes finalized sub-graph data.
    // The earlier expectation against `<cg>/context/<sub>` (contextGraphDataUri's
    // 2-arg form) read from a graph URI the publisher never populates.
    expect(finalizedSparql).toContain(`GRAPH <${DATA_GRAPH}/supply-chain>`);
    expect(finalizedSparql).not.toContain(`GRAPH <${DATA_GRAPH}/context/supply-chain>`);
    expect(finalizedSparql).toContain(`GRAPH <${DATA_GRAPH}/_meta>`);
    expect(finalizedSparql).not.toContain(`GRAPH <${DATA_GRAPH}/context/supply-chain/_meta>`);
    expect(finalizedSparql).toContain(`GRAPH <${DATA_GRAPH}/supply-chain/_private>`);
    expect(finalizedSparql).not.toContain(`GRAPH <${DATA_GRAPH}/_private>`);
    expect(swmSparql).toContain(`GRAPH <${DATA_GRAPH}/supply-chain/_shared_memory>`);
    expect(swmSparql).toContain(`GRAPH <${DATA_GRAPH}/supply-chain/_private>`);
    expect(swmSparql).not.toContain(`GRAPH <${DATA_GRAPH}/_private>`);
  });

  it('applies representative filters outside the public/private source union', () => {
    const sparql = buildEpcisQuery(
      {
        finalized: false,
        epc: 'urn:epc:id:sgtin:4012345.011111.1001',
        bizStep: 'shipping',
        from: '2024-01-01T00:00:00Z',
        to: '2024-02-01T00:00:00Z',
        eventType: 'ObjectEvent',
      },
      CONTEXT_GRAPH_ID,
    );

    expect(sparql).toContain(`GRAPH <${SHARED_MEMORY_GRAPH}>`);
    expect(sparql).toContain(`GRAPH <${PRIVATE_GRAPH}>`);
    // Blazegraph-compat rewrite (#789): epc filter uses VALUES, not UNION.
    expect(sparql).toContain('VALUES ?_epcPred { <https://gs1.github.io/EPCIS/epcList> <https://ref.gs1.org/epcis/epcList> <https://gs1.github.io/EPCIS/childEPCs> <https://ref.gs1.org/epcis/childEPCs> }');
    expect(sparql).toContain('FILTER(STR(?_epcValue) = "urn:epc:id:sgtin:4012345.011111.1001")');
    expect(sparql).toContain('https://ref.gs1.org/cbv/BizStep-shipping');
    expect(sparql).toContain('xsd:dateTime("2024-01-01T00:00:00Z")');
    expect(sparql).toContain('xsd:dateTime("2024-02-01T00:00:00Z")');
    expect(sparql).toContain('FILTER(?eventType = <https://gs1.github.io/EPCIS/ObjectEvent>)');
  });
});

describe('escapeSparql', () => {
  it('escapes backslashes', () => {
    expect(escapeSparql('a\\b')).toBe('a\\\\b');
  });

  it('escapes double quotes', () => {
    expect(escapeSparql('say "hello"')).toBe('say \\"hello\\"');
  });

  it('leaves normal strings unchanged', () => {
    expect(escapeSparql('urn:epc:id:sgtin:123')).toBe('urn:epc:id:sgtin:123');
  });
});

describe('normalizeGs1Vocabulary', () => {
  it('converts BizStep shorthand to full GS1 URI', () => {
    expect(normalizeGs1Vocabulary('BizStep', 'assembling')).toBe('https://ref.gs1.org/cbv/BizStep-assembling');
    expect(normalizeGs1Vocabulary('BizStep', 'receiving')).toBe('https://ref.gs1.org/cbv/BizStep-receiving');
    expect(normalizeGs1Vocabulary('BizStep', 'shipping')).toBe('https://ref.gs1.org/cbv/BizStep-shipping');
  });

  it('converts Disp shorthand to full GS1 URI', () => {
    expect(normalizeGs1Vocabulary('Disp', 'in_transit')).toBe('https://ref.gs1.org/cbv/Disp-in_transit');
    expect(normalizeGs1Vocabulary('Disp', 'in_progress')).toBe('https://ref.gs1.org/cbv/Disp-in_progress');
  });

  it('passes through full URIs unchanged for both prefixes', () => {
    const bizStepUri = 'https://ref.gs1.org/cbv/BizStep-assembling';
    const dispUri = 'https://ref.gs1.org/cbv/Disp-in_transit';
    expect(normalizeGs1Vocabulary('BizStep', bizStepUri)).toBe(bizStepUri);
    expect(normalizeGs1Vocabulary('Disp', dispUri)).toBe(dispUri);
  });

  it('throws on empty string', () => {
    expect(() => normalizeGs1Vocabulary('BizStep', '')).toThrow('Invalid BizStep value');
    expect(() => normalizeGs1Vocabulary('Disp', '')).toThrow('Invalid Disp value');
  });
});

describe('normalizeBizStep', () => {
  it('converts shorthand to full GS1 URI', () => {
    expect(normalizeBizStep('assembling')).toBe('https://ref.gs1.org/cbv/BizStep-assembling');
    expect(normalizeBizStep('receiving')).toBe('https://ref.gs1.org/cbv/BizStep-receiving');
    expect(normalizeBizStep('shipping')).toBe('https://ref.gs1.org/cbv/BizStep-shipping');
  });

  it('passes through full URIs unchanged', () => {
    const uri = 'https://ref.gs1.org/cbv/BizStep-assembling';
    expect(normalizeBizStep(uri)).toBe(uri);
  });

  it('throws on empty string', () => {
    expect(() => normalizeBizStep('')).toThrow('Invalid bizStep');
  });
});


it.each([10_001, Number.POSITIVE_INFINITY, Number.NaN, 0.5])('rejects unsupported pagination offset %s', offset => {
  expect(() => buildEpcisQuery({ offset }, 'pagination-bound')).toThrow('offset must be a safe integer no greater than 10000');
});
it('accepts the maximum bounded offset', () => {
  expect(buildEpcisQuery({ offset: 10_000 }, 'pagination-bound')).toContain('OFFSET 10000');
});
it('looks for the events of a page up to its end, beyond the row limit of one page', () => {
  const sparql = buildEpcisPageQuery({ limit: 5_000, offset: 10_000 }, 'pagination-bound');
  expect(sparql).toMatch(/LIMIT 11000$/);
  expect(sparql).not.toContain('OFFSET');
});
