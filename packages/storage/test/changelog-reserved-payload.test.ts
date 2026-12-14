// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { ChangelogStore, OxigraphStore, prepareSubjectProjection } from '../src/index.js';

it.each(['<urn:unused>', '42', 'true', '"unused"', 'UNDEF', '"unused"^^<urn:type>'])('rejects reserved targets after a VALUES column %s before either dispatch and preserves existing rows', async first => {
  const raw = new OxigraphStore(); const log = new ChangelogStore(raw);
  try {
    await log.insert([{ graph: 'urn:public', subject: 'urn:s', predicate: 'urn:p', object: '"existing"' }]);
    const readRows = 'SELECT ?s ?p ?o WHERE { GRAPH <urn:dkg:changelog> { ?s ?p ?o } } ORDER BY ?s ?p ?o';
    const before = await raw.query(readRows);
    const update = vi.spyOn(raw, 'update'); const query = vi.spyOn(raw, 'query');
    for (const target of ['urn:dkg:changelog', 'urn:dkg:change\\u006cog']) {
      const request = `DELETE { GRAPH ?g { ?s ?p ?o } } WHERE { VALUES (?unused ?g) { (${first} <${target}>) } GRAPH ?g { ?s ?p ?o } }`;
      await expect(log.update(request)).rejects.toThrow(/reserved/i);
      await expect(log.query(request)).rejects.toThrow(/reserved/i);
    }
    expect(update).not.toHaveBeenCalled(); expect(query).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(await raw.query(readRows)).toEqual(before);
    expect(await log.headSeq()).toBe(1);
  } finally { vi.restoreAllMocks(); await raw.close(); }
});

it.each(['https://example.org/#x', String.raw`https://example.org/\u0023x`])('rejects a reserved column hidden after a fragment IRI %s', async fragment => {
  const raw = new OxigraphStore(); const log = new ChangelogStore(raw);
  try {
    await log.insert([{ graph: 'urn:public', subject: 'urn:s', predicate: 'urn:p', object: '"existing"' }]);
    const readRows = 'SELECT ?s ?p ?o WHERE { GRAPH <urn:dkg:changelog> { ?s ?p ?o } } ORDER BY ?s ?p ?o';
    const before = await raw.query(readRows);
    const update = vi.spyOn(raw, 'update'); const query = vi.spyOn(raw, 'query');
    for (const target of ['urn:dkg:changelog', String.raw`urn:dkg:change\u006cog`]) {
      const request = `DELETE { GRAPH ?g { ?s ?p ?o } } WHERE { VALUES (?a ?b ?g) { (<urn:first> <${fragment}> <${target}>) } GRAPH ?g { ?s ?p ?o } }`;
      await expect(log.update(request)).rejects.toThrow(/reserved/i);
      await expect(log.query(request)).rejects.toThrow(/reserved/i);
    }
    expect(update).not.toHaveBeenCalled(); expect(query).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(await raw.query(readRows)).toEqual(before);
    expect(await log.headSeq()).toBe(1);
  } finally { vi.restoreAllMocks(); await raw.close(); }
});

it('rejects reserved references after a comparison comment containing an IRI terminator and quote', async () => {
  const raw = new OxigraphStore(); const log = new ChangelogStore(raw);
  try {
    await log.insert([{ graph: 'urn:public', subject: 'urn:s', predicate: 'urn:p', object: '"existing"' }]);
    const readRows = 'SELECT ?s ?p ?o WHERE { GRAPH <urn:dkg:changelog> { ?s ?p ?o } } ORDER BY ?s ?p ?o';
    const before = await raw.query(readRows);
    const update = vi.spyOn(raw, 'update'); const query = vi.spyOn(raw, 'query');
    const request = `DELETE { GRAPH ?g { ?s ?p ?o } } WHERE {
      FILTER(0<1#>"
      )
      VALUES ?g { <urn:dkg:changelog> }
      GRAPH ?g { ?s ?p ?o }
      # "
    }`;
    await expect(log.update(request)).rejects.toThrow(/reserved/i);
    await expect(log.query(request)).rejects.toThrow(/reserved/i);
    expect(update).not.toHaveBeenCalled(); expect(query).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(await raw.query(readRows)).toEqual(before);
    expect(await log.headSeq()).toBe(1);
  } finally { vi.restoreAllMocks(); await raw.close(); }
});

it.each([
  '"See <urn:dkg:changelog>"',
  "'See <urn:dkg:changelog>'",
  '"""See\n<urn:dkg:changelog>"""',
  "'''See\n<urn:dkg:changelog>'''",
  '"quoted \\"<urn:dkg:changelog>\\""',
])('stores reserved IRI text as a literal payload: %s', async literal => {
  const raw = new OxigraphStore(); const log = new ChangelogStore(raw);
  try {
    await log.update(`INSERT DATA { GRAPH <urn:public:meta> { <urn:description> <urn:text> ${literal} } }`, { touchedGraphs: ['urn:public:meta'] });
    expect(await raw.countQuads('urn:public:meta')).toBe(1);
    expect(await log.headSeq()).toBe(1);
  } finally { await raw.close(); }
});

it('ignores a reserved IRI in a comment but rejects an actual target after that comment through both update entry points', async () => {
  const raw = new OxigraphStore(); const log = new ChangelogStore(raw);
  try {
    await log.update('# Reference <urn:dkg:changelog>\nINSERT DATA { GRAPH <urn:public:meta> { <urn:s> <urn:p> "ok" } }', { touchedGraphs: ['urn:public:meta'] });
    const update = vi.spyOn(raw, 'update');
    for (const target of ['urn:dkg:changelog', 'urn:dkg:change\\u006cog']) {
      const request = `# allowed comment <urn:dkg:changelog>\nINSERT DATA { GRAPH <${target}> { <urn:s> <urn:p> "bad" } }`;
      await expect(log.update(request)).rejects.toThrow(/reserved/i);
      await expect(log.query(request)).rejects.toThrow(/reserved/i);
    }
    expect(update).not.toHaveBeenCalled();
    expect(await log.headSeq()).toBe(1);
  } finally { vi.restoreAllMocks(); await raw.close(); }
});

it('refuses an unterminated payload before dispatch rather than guessing whether its reserved IRI is quoted', async () => {
  const raw = new OxigraphStore(); const log = new ChangelogStore(raw);
  const update = vi.spyOn(raw, 'update');
  try {
    await expect(log.update('INSERT DATA { GRAPH <urn:public> { <urn:s> <urn:p> "<urn:dkg:changelog> } }')).rejects.toThrow(/malformed SPARQL/);
    expect(update).not.toHaveBeenCalled();
  } finally { vi.restoreAllMocks(); await raw.close(); }
});


it('rejects escaped reserved targets without any unescaped IRI trigger, through update and query', async () => {
  const raw = new OxigraphStore(); const log = new ChangelogStore(raw);
  const update = vi.spyOn(raw, 'update');
  try {
    for (const target of ['urn:dkg:change\\u006cog', 'urn:dkg:change\\U0000006Cog']) {
      const request = `INSERT DATA { GRAPH <${target}> { <urn:s> <urn:p> "bad" } }`;
      expect(request).not.toContain('<urn:dkg:changelog>');
      await expect(log.update(request)).rejects.toThrow(/reserved/i);
      await expect(log.query(request)).rejects.toThrow(/reserved/i);
    }
    expect(update).not.toHaveBeenCalled();
    expect(await log.headSeq()).toBe(0);
  } finally { vi.restoreAllMocks(); await raw.close(); }
});

it('keeps graph validation separate from projection data and rejects reserved destinations', async () => {
  const raw = new OxigraphStore();
  const log = new ChangelogStore(raw);
  const graph = 'urn:public', root = 'urn:root', reserved = 'urn:dkg:changelog';
  const reference = { subject: root, predicate: 'urn:link', object: reserved, graph };
  try {
    const replace = prepareSubjectProjection({ graph, root, keepPredicates: [] }, [reference]);
    expect(await replace(log, 'test.projection')).toBe(true);
    const row = await raw.query('ASK { GRAPH <urn:public> { <urn:root> <urn:link> <urn:dkg:changelog> } }');
    expect(row).toEqual({ type: 'boolean', value: true });
    const update = vi.spyOn(raw, 'update');
    const bad = prepareSubjectProjection({ graph: reserved, root, keepPredicates: [] }, []);
    await expect(bad(log, 'test.projection')).rejects.toThrow(/reserved/i);
    expect(() => prepareSubjectProjection({ graph, root, keepPredicates: [] },
      [{ ...reference, graph: reserved }])).toThrow(/multiple graphs/);
    expect(update).not.toHaveBeenCalled();
    expect(await log.headSeq()).toBe(1);
  } finally { vi.restoreAllMocks(); await raw.close(); }
});

it('retains opaque update checks if a decorator changes a prepared projection', async () => {
  const raw = new OxigraphStore();
  const log = new ChangelogStore(raw);
  const replace = prepareSubjectProjection({ graph: 'urn:public', root: 'urn:s', keepPredicates: [] }, []);
  try {
    const replaceTarget = new Proxy(log, {
      get(target, field, receiver) {
        if (field !== 'update') return Reflect.get(target, field, receiver);
        return (query: string, options: Parameters<ChangelogStore['update']>[1]) =>
          target.update(query.replaceAll('<urn:public>', '<urn:dkg:changelog>'), options);
      },
    });
    await expect(replace(replaceTarget, 'test.projection')).rejects.toThrow(/reserved/i);
    expect(await log.headSeq()).toBe(0);
  } finally { await raw.close(); }
});
