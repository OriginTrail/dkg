// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { ChangelogStore, GraphSetIndexStore, OxigraphStore, PreparedSubjectProjection, tryReplaceSubjectProjection } from '../src/index.js';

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
    const replace = new PreparedSubjectProjection({ graph, root, keepPredicates: [] }, [reference]);
    const indexed = new GraphSetIndexStore(log, { revalidateMs: 100_000 });
    const scan = vi.spyOn(log, 'readGraphInventory');
    expect(await indexed.listGraphs()).toEqual([]);
    expect(scan).toHaveBeenCalledTimes(1);
    const options = { source: 'test.projection' };
    const opaque = vi.spyOn(log, 'update');
    expect(await tryReplaceSubjectProjection(indexed, replace, options)).toBe(true);
    expect(opaque).not.toHaveBeenCalled();
    expect(await indexed.listGraphs()).toEqual([graph]);
    expect(scan).toHaveBeenCalledTimes(1);
    const row = await raw.query('ASK { GRAPH <urn:public> { <urn:root> <urn:link> <urn:dkg:changelog> } }');
    expect(row).toEqual({ type: 'boolean', value: true });
    expect(await log.headSeq()).toBe(1);
    const clear = new PreparedSubjectProjection({ graph, root, keepPredicates: [] }, []);
    expect(await tryReplaceSubjectProjection(indexed, clear, options)).toBe(true);
    expect(await raw.countQuads(graph)).toBe(0);
    expect(await indexed.listGraphs()).toEqual([]);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(opaque).not.toHaveBeenCalled();
    const update = vi.spyOn(raw, 'update');
    const bad = new PreparedSubjectProjection({ graph: reserved, root, keepPredicates: [] }, []);
    await expect(tryReplaceSubjectProjection(indexed, bad, options)).rejects.toThrow(/reserved/i);
    expect(() => new PreparedSubjectProjection({ graph, root, keepPredicates: [] },
      [{ ...reference, graph: reserved }])).toThrow(/multiple graphs/);
    expect(update).not.toHaveBeenCalled();
    expect(await log.headSeq()).toBe(2);
  } finally { vi.restoreAllMocks(); await raw.close(); }
});

it('binds the destination to the prepared rows and keeps raw text under the opaque update policy', async () => {
  const raw = new OxigraphStore();
  const log = new ChangelogStore(raw);
  const graph = 'urn:public', root = 'urn:s', reserved = 'urn:dkg:changelog';
  const selection = { graph, root, keepPredicates: [] };
  const row = { graph, subject: root, predicate: 'urn:link', object: reserved };
  const projection = new PreparedSubjectProjection(selection, [row]);
  const update = vi.spyOn(raw, 'update');
  try {
    selection.graph = reserved;
    row.graph = reserved;
    await log.replaceSubjectProjection(projection, { source: 'test.projection' });
    expect(update).toHaveBeenCalledTimes(1);
    const [statement, options] = update.mock.calls[0];
    expect(options).toMatchObject({ writtenGraphs: [graph], touchedGraphs: [graph], source: 'test.projection' });
    expect(await raw.countQuads(graph)).toBe(1);
    await expect(log.update(statement, options)).rejects.toThrow(/reserved/i);
    await expect(log.update(statement.replaceAll('<urn:public>', '<urn:dkg:changelog>'), options)).rejects.toThrow(/reserved/i);
    expect(update).toHaveBeenCalledTimes(1);
    expect(await log.headSeq()).toBe(1);
  } finally { vi.restoreAllMocks(); await raw.close(); }
});

it.each(['relative', 'https://example.org/%zz'])('applies the write policy to every projection IRI including %s', invalid => {
  const graph = 'urn:public', root = 'urn:s';
  const selection = { graph, root, keepPredicates: [] };
  const row = { graph, subject: root, predicate: 'urn:link', object: '"ok"' };
  const error = /relative-iri|rfc3987-iri/;
  for (const invalidSelection of [
    { graph: invalid }, { root: invalid }, { keepPredicates: [invalid] },
    { related: { subjectPrefix: 'urn:member:', anchors: [invalid] } },
  ]) {
    expect(() => new PreparedSubjectProjection({ ...selection, ...invalidSelection }, [])).toThrow(error);
  }
  for (const term of [
    { subject: invalid }, { predicate: invalid }, { object: invalid }, { object: `"42"^^<${invalid}>` },
  ]) {
    expect(() => new PreparedSubjectProjection(selection, [{ ...row, ...term }])).toThrow(error);
  }
});
