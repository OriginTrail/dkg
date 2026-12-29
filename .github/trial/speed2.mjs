// Two versions of the server on copies of one large store: the node's own questions and writes, each one asked of both in turns.
import { createHash } from 'node:crypto';
import { TMP, say, start, copy, size, sleep, middle, NQUADS, JSON_ROWS } from './lib.mjs';
import { parts, assets, rowsOf, metaOf, metaRows, sharedMetaOf, sharedOf, cg, ual, CGS, HEX, D, X, TYPE, S } from './data.mjs';
const OLD = '0.5.8', NEW = '0.5.14', TURN = Number(process.env.TURN ?? 1), LOADS = Number(process.env.LOADS ?? 1), PART = process.env.PART ?? '', ONLY = process.env.ONLY ? new RegExp(process.env.ONLY) : null;
const versions = TURN % 2 ? [OLD, NEW] : [NEW, OLD], xsd = (v, t) => `"${v}"^^<${X}${t}>`;
const f = (ms) => (ms < 10 ? ms.toFixed(2) : ms < 100 ? ms.toFixed(1) : String(Math.round(ms)));
// Loading, in turns.
const times = { [OLD]: [], [NEW]: [] }; let dir;
const lists = [...parts(5000)].map((p) => Buffer.from(p.join(''))), rowsAll = 0;
for (let i = 0; i < LOADS; i++) for (const v of versions) {
  const own = `${TMP}/load-${i}-${v}`, s = await start(v, own), t = performance.now(); for (const b of lists) await s.load(b);
  times[v].push(performance.now() - t); const m = s.memory(); const stop = await s.stop(); say(`load ${i + 1} ${v}: ${(times[v].at(-1) / 1000).toFixed(1)} s, memory ${m.now} MB (own ${m.own}), at most ${m.most} MB, stop ${Math.round(stop)} ms, ${size(own).mb} MB on disk`);
  if (i === LOADS - 1 && v === OLD) dir = own;
}
lists.length = 0;
// Jobs of a publish queue, 3,000 of them.
{ const s = await start(OLD, dir); const G = 'urn:dkg:publisher:control'; let rows = [];
  for (let i = 0; i < 3000; i++) { const j = `<urn:dkg:job:${i}>`, st = ['accepted', 'claimed', 'finalized', 'failed', 'finalized', 'finalized'][i % 6]; rows.push(`${j} <${D}jobStatus> "${st}"`, `${j} <${D}acceptedAt> ${xsd(1767000000000 + i * 997, 'integer')}`, `${j} <${D}payload> ${JSON.stringify(JSON.stringify({ jobId: `job-${i}`, status: st, roots: [`urn:dkg:entity:${i}:0`], note: 'x'.repeat(600) }))}`, ...(i % 10 ? [`${j} <${D}lifecycleKey> "key-${i}"`] : []), ...(st === 'failed' ? [`${j} <${D}nextRetryAt> ${xsd(1767000000000 + i * 1000, 'integer')}`] : [])); }
  await s.load(rows.map((r) => `${r} <${G}> .\n`).join('')); await s.stop(); }
copy(dir, `${TMP}/new`);
const LIMITED = PART === 'writes' ? {} : { args: ['--timeout-s', '40'] }, servers = { [OLD]: await start(OLD, dir, LIMITED), [NEW]: await start(NEW, `${TMP}/new`, LIMITED) }; await sleep(3000);
for (const v of [OLD, NEW]) { const m = servers[v].memory(); say(`memory just started ${v}: ${m.now} MB (own ${m.own})`); }
// Whole numbers per question: which graphs and entities a turn takes.
const by = (lo, hi) => assets.filter((a) => a.rows >= lo && a.rows <= hi && a.n < 9000), small = by(5, 50), mid = by(250, 350), big = by(1500, 2000), at = (list, i) => list[(i * 37) % list.length], some = (list, i, n) => Array.from({ length: n }, (_, k) => list[(i * 37 + k * 11) % list.length]);
const G20 = assets.at(-1).graph, G100 = assets.at(-6).graph, all = (g) => `GRAPH <${g}> { ?s ?p ?o }`, V = (list) => list.map((g) => `<${g}>`).join(' '), ofCg = (c) => assets.filter((a) => a.c === c), text = (t) => JSON.stringify(t), M = metaOf, SM = sharedMetaOf;
const Q = {
  'whole graph, 5 to 50 rows': (i) => `SELECT ?s ?p ?o WHERE { ${all(at(small, i).graph)} } LIMIT 51`,
  'whole graph, 300 rows': (i) => `SELECT ?s ?p ?o WHERE { ${all(at(mid, i).graph)} } LIMIT 351`,
  'whole graph, 1,500 to 2,000 rows': (i) => `SELECT ?s ?p ?o WHERE { ${all(at(big, i).graph)} } LIMIT 2001`,
  'whole graph, 20,000 rows': () => `SELECT ?s ?p ?o WHERE { ${all(G20)} } LIMIT 20001`,
  'whole graph, 100,000 rows': () => `SELECT ?s ?p ?o WHERE { ${all(G100)} } LIMIT 100001`,
  'whole graph as quads, 1,500 to 2,000 rows': (i) => [`CONSTRUCT { ?s ?p ?o } WHERE { ${all(at(big, i).graph)} } LIMIT 2001`],
  'count of one graph, 300 rows': (i) => `SELECT (COUNT(*) AS ?count) WHERE { ${all(at(mid, i).graph)} }`,
  'count of one graph, 100,000 rows': () => `SELECT (COUNT(*) AS ?count) WHERE { ${all(G100)} }`,
  'rows and letters of a graph, 1,500 to 2,000 rows': (i) => `SELECT (COUNT(*) AS ?rows) (SUM(STRLEN(STR(?s)) + STRLEN(STR(?p)) + STRLEN(STR(?o)) + IF(isLITERAL(?o), STRLEN(STR(DATATYPE(?o))), 0)) AS ?characters) WHERE { ${all(at(big, i).graph)} }`,
  'rows and letters of a graph, 100,000 rows': () => `SELECT (COUNT(*) AS ?rows) (SUM(STRLEN(STR(?s)) + STRLEN(STR(?p)) + STRLEN(STR(?o)) + IF(isLITERAL(?o), STRLEN(STR(DATATYPE(?o))), 0)) AS ?characters) WHERE { ${all(G100)} }`,
  'page of 256, first, 1,500 to 2,000 rows': (i) => `SELECT ?s ?p ?o WHERE { ${all(at(big, i).graph)} } ORDER BY ?s ?p ?o LIMIT 256 OFFSET 0`,
  'page of 256, sixth, 1,500 to 2,000 rows': (i) => `SELECT ?s ?p ?o WHERE { ${all(at(big, i).graph)} } ORDER BY ?s ?p ?o LIMIT 256 OFFSET 1280`,
  'page of 256 in the middle of 20,000 rows': () => `SELECT ?s ?p ?o WHERE { ${all(G20)} } ORDER BY ?s ?p ?o LIMIT 256 OFFSET 10240`,
  'page of 256 in the middle of 100,000 rows': () => `SELECT ?s ?p ?o WHERE { ${all(G100)} } ORDER BY ?s ?p ?o LIMIT 256 OFFSET 51200`,
  'does a graph have rows': (i) => `ASK { ${all(at(small, i).graph)} }`,
  'is a triple there': (i) => { const a = at(mid, i); return `ASK { GRAPH <${a.graph}> { <urn:dkg:entity:${a.n}:3> <${S}position> ${xsd(3, 'integer')} } }`; },
  'all graphs with rows': () => 'SELECT ?g WHERE { GRAPH ?g {} FILTER EXISTS { SELECT ?g WHERE { GRAPH ?g { ?s ?p ?o } } LIMIT 1 } }',
  'all registered graphs': () => 'SELECT ?g WHERE { GRAPH ?g {} }',
  'count of the whole store': () => 'SELECT (COUNT(*) AS ?c) WHERE { { ?s ?p ?o } UNION { GRAPH ?g { ?s ?p ?o } } }',
  'which of 100 graphs have content': (i) => `SELECT ?g WHERE { VALUES ?g { ${V(some(small, i, 100).map((a) => (a.n % 2 ? a.graph : `${a.graph}/gone`)))} } FILTER EXISTS { GRAPH ?g { ?s ?p ?o } } }`,
  '20 graphs in one answer': (i) => `SELECT ?g ?s ?p ?o WHERE { VALUES ?g { ${V(some(mid, i, 20).map((a) => a.graph))} } GRAPH ?g { ?s ?p ?o } } LIMIT 10001`,
  '250 graphs in one answer': (i) => `SELECT ?g ?s ?p ?o WHERE { VALUES ?g { ${V(some(small, i, 250).map((a) => a.graph))} } GRAPH ?g { ?s ?p ?o } }`,
  '250 graphs without join requests': (i) => `SELECT ?g ?s ?p ?o WHERE { VALUES ?g { ${V(some(small, i, 250).map((a) => a.graph))} } GRAPH ?g { ?s ?p ?o } FILTER(!isIRI(?s) || !STRSTARTS(STR(?s), "did:dkg:join-request:")) }`,
  'counts of 100 graphs, joined by UNION': (i) => `SELECT ?g ?count WHERE { ${some(mid, i, 100).map((a) => `{ SELECT (<${a.graph}> AS ?g) (COUNT(*) AS ?count) WHERE { GRAPH <${a.graph}> { ?s ?p ?o } } }`).join(' UNION ')} } ORDER BY ?g`,
  'counts of 50 graphs with VALUES and GROUP BY': (i) => `SELECT ?g (COUNT(*) AS ?c) WHERE { VALUES ?g { ${V(some(mid, i, 50).map((a) => a.graph))} } GRAPH ?g { ?s ?p ?o } } GROUP BY ?g`,
  'rows of 50 graphs up to a bound': (i) => `SELECT (COUNT(*) AS ?n) WHERE { { SELECT ?s WHERE { VALUES ?g { ${V(some(mid, i, 50).map((a) => a.graph))} } GRAPH ?g { ?s ?p ?o } } LIMIT 5000 } }`,
  'statistics of 20 graphs': (i) => `SELECT ?g (COUNT(DISTINCT ?s) AS ?entities) (COUNT(*) AS ?triples) WHERE { ${some(mid, i, 20).map((a) => `{ GRAPH <${a.graph}> { ?s ?p ?o } BIND(<${a.graph}> AS ?g) }`).join(' UNION ')} } GROUP BY ?g`,
  'shared memory of a graph, first page of 1,000': (i) => `SELECT DISTINCT ?s ?p ?o WHERE { VALUES ?g { ${V(ofCg(5 * (i % 8)).filter((a) => a.shared).slice(0, 40).map((a) => `${sharedOf(a.c)}/${HEX}/${a.n}`))} } GRAPH ?g { ?s ?p ?o } } ORDER BY ?s ?p ?o OFFSET 0 LIMIT 1000`,
  'chosen roots in 250 graphs': (i) => { const l = ofCg(i % CGS); return [`CONSTRUCT { ?s ?p ?o } WHERE { VALUES ?g { ${V(l.map((a) => a.graph))} } GRAPH ?g { VALUES ?rootValue { "urn:dkg:entity:${l[3].n}:0" "urn:dkg:entity:${l[9].n}:1" } ?s ?p ?o . FILTER(STR(?s) = ?rootValue || STRSTARTS(STR(?s), CONCAT(?rootValue, "/.well-known/genid/"))) } }`]; },
  'declared context graphs': () => { const c = Array.from({ length: CGS }, (_, i) => i); return `SELECT DISTINCT ?ctxGraph WHERE { VALUES (?ctxGraph ?metaGraph) { ${c.map((i) => `(<${cg(i)}> <${M(i)}>)`).join(' ')} } VALUES ?rootType { <${D}ContextGraph> <${D}PrivateContextGraph> } { GRAPH <did:dkg:context-graph:ontology> { ?ctxGraph <${TYPE}> ?rootType } } UNION { GRAPH <did:dkg:context-graph:agents> { ?ctxGraph <${TYPE}> ?rootType } } UNION { GRAPH ?metaGraph { ?ctxGraph <${TYPE}> ?rootType } } }`; },
  'version marks of all assets': (i) => `SELECT ?ual ?scopeVersion WHERE { GRAPH <${M(i % CGS)}> { ?ual <${D}contentScopeVersion> ?scopeVersion . } } LIMIT 100001`,
  'list of all assets with OPTIONAL': (i) => `SELECT ?ual ?scopeVersion ?kaUal ?assertionVersion ?assertionGraph ?contextGraph ?publicTripleCount ?privateTripleCount ?status ?subGraphName WHERE { GRAPH <${M(i % CGS)}> { ?ual <${D}contentScopeVersion> ?scopeVersion ; <${D}kaUal> ?kaUal ; <${D}assertionVersion> ?assertionVersion ; <${D}assertionGraph> ?assertionGraph ; <${D}contextGraph> ?contextGraph ; <${D}publicTripleCount> ?publicTripleCount ; <${D}privateTripleCount> ?privateTripleCount ; <${D}status> ?status . OPTIONAL { ?ual <${D}subGraphName> ?subGraphName } } } LIMIT 100001`,
  'list of 20 named assets with OPTIONAL': (i) => `SELECT ?ual ?scopeVersion ?kaUal ?assertionVersion ?assertionGraph ?contextGraph ?publicTripleCount ?privateTripleCount ?status ?subGraphName WHERE { GRAPH <${M(i % CGS)}> { VALUES ?ual { ${V(ofCg(i % CGS).slice(10, 30).map((a) => ual(a.n)))} } ?ual <${D}contentScopeVersion> ?scopeVersion ; <${D}kaUal> ?kaUal ; <${D}assertionVersion> ?assertionVersion ; <${D}assertionGraph> ?assertionGraph ; <${D}contextGraph> ?contextGraph ; <${D}publicTripleCount> ?publicTripleCount ; <${D}privateTripleCount> ?privateTripleCount ; <${D}status> ?status . OPTIONAL { ?ual <${D}subGraphName> ?subGraphName } } } LIMIT 100001`,
  'private assets of a graph': (i) => `SELECT DISTINCT ?ual ?scopeVersion ?kaUal ?assertionVersion ?assertionGraph ?privateCount WHERE { GRAPH <${M(i % CGS)}> { ?ual <${D}contentScopeVersion> ?scopeVersion ; <${D}kaUal> ?kaUal ; <${D}assertionVersion> ?assertionVersion ; <${D}assertionGraph> ?assertionGraph ; <${D}privateTripleCount> ?privateCount ; <${D}status> ?status . FILTER(?status IN ("confirmed", "tentative")) } }`,
  'metadata of one asset': (i) => `SELECT ?predicate ?object WHERE { GRAPH <${M(at(mid, i).c)}> { <${ual(at(mid, i).n)}> ?predicate ?object } } LIMIT 257`,
  'metadata of 100 assets with VALUES': (i) => `SELECT ?s ?p ?o WHERE { VALUES ?s { ${V(ofCg(i % CGS).slice(0, 100).map((a) => ual(a.n)))} } GRAPH <${M(i % CGS)}> { ?s ?p ?o } }`,
  'metadata of 100 assets as quads': (i) => [`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${M(i % CGS)}> { VALUES ?s { ${V(ofCg(i % CGS).slice(0, 100).map((a) => ual(a.n)))} } ?s ?p ?o . } }`],
  'assertions that left working memory': (i) => `SELECT ?lifecycle ?name WHERE { GRAPH <${M(i % CGS)}> { ?lifecycle <${D}assertionName> ?an ; <${D}memoryLayer> ?ml } FILTER(isIRI(?lifecycle)) FILTER(?ml != "WM") BIND(STR(?an) AS ?name) FILTER(?name != "") } LIMIT 100001`,
  'graphs of shared assertions': (i) => `SELECT DISTINCT ?g WHERE { GRAPH <${M(i % CGS)}> { ?lifecycle <${D}assertionGraph> ?g ; <${D}memoryLayer> ?layer . FILTER(?layer != "WM") } }`,
  'rows of the subjects with a record': (i) => `SELECT DISTINCT ?s ?p ?o WHERE { VALUES (?s ?lifecycle) { ${ofCg(i % CGS).slice(0, 60).map((a) => `(<${cg(a.c)}/assertion/${HEX}/name-${a.n}> <${cg(a.c)}/assertion/${HEX}/name-${a.n}/lifecycle>)`).join(' ')} } GRAPH <${M(i % CGS)}> { ?lifecycle <${D}assertionName> ?an ; <${D}memoryLayer> ?ml . ?s ?p ?o } FILTER(?ml != "WM") FILTER(STR(?an) != "") FILTER(STRENDS(STR(?s), CONCAT("/", STR(?an)))) }`,
  'plan of the metadata, rows of each subject': (i) => { const g = M(i % CGS), scan = `{ SELECT ?s WHERE { GRAPH <${g}> { ?s ?p ?o } } LIMIT 400001 }`; return `SELECT ?scanned ?s ?count WHERE { { SELECT (COUNT(*) AS ?scanned) WHERE { ${scan} } } UNION { { SELECT ?s (COUNT(*) AS ?count) WHERE { ${scan} } GROUP BY ?s } FILTER(!isIRI(?s) || !STRSTARTS(STR(?s), "did:dkg:join-request:")) FILTER( ?s = <${cg(i % CGS)}> || STRSTARTS(STR(?s), "did:dkg:activity:") || EXISTS { GRAPH <${g}> { ?s <${D}contentScopeVersion> ?scopeVersion ; <${D}status> "confirmed" . } FILTER(STR(?scopeVersion) = "2") FILTER(REGEX(STR(?s), "^did:dkg:[^/]+/0x[0-9A-Fa-f]{40}/[0-9]+$")) } || EXISTS { GRAPH <${g}> { ?s (<${D}memoryLayer> | (^<${D}assertionGraph>/<${D}memoryLayer>) | (<http://www.w3.org/ns/prov#generated>/<${D}memoryLayer>) | (<http://www.w3.org/ns/prov#used>/<${D}memoryLayer>)) ?ml } FILTER(?ml != "WM") } ) } } LIMIT 100002`; },
  'fresh shares since a time': (i) => `SELECT DISTINCT ?s WHERE { GRAPH <${SM(5 * (i % 8))}> { ?s <${D}publishedAt> ?ts . FILTER(?ts >= "2026-06-01T00:00:00.000Z"^^<${X}dateTime>) } } LIMIT 100001`,
  'heads of fresh shares': (i) => `SELECT DISTINCT ?s WHERE { GRAPH <${SM(5 * (i % 8))}> { ?s <${D}contentScopeVersion> 2 ; <${D}kaUal> ?headUal ; <${D}assertionVersion> ?headVersion ; <${D}shareOperationId> ?shareId . ?headOperation <${TYPE}> <${D}WorkspaceOperation> ; <${D}contentScopeVersion> 2 ; <${D}kaUal> ?headUal ; <${D}assertionVersion> ?headVersion ; <${D}shareOperationId> ?shareId ; <${D}publishedAt> ?ts . FILTER(?ts >= "2026-06-01T00:00:00.000Z"^^<${X}dateTime>) } } LIMIT 100001`,
  'graphs of fresh shares': (i) => `SELECT DISTINCT ?op ?head ?ual ?version ?shareId ?assertionGraph WHERE { GRAPH <${SM(5 * (i % 8))}> { ?op <${TYPE}> <${D}WorkspaceOperation> ; <${D}contentScopeVersion> ?opScope ; <${D}contextGraphId> ?operationContextGraphId ; <${D}kaUal> ?ual ; <${D}assertionVersion> ?version ; <${D}shareOperationId> ?shareId ; <${D}publishedAt> ?ts . ?head <${D}contentScopeVersion> ?headScope ; <${D}kaUal> ?ual ; <${D}assertionVersion> ?version ; <${D}shareOperationId> ?shareId ; <${D}assertionGraph> ?assertionGraph . FILTER(STR(?opScope) = "2") FILTER(STR(?headScope) = "2") FILTER(STR(?operationContextGraphId) = "${HEX}/graph-${5 * (i % 8)}") FILTER(?ts >= "2026-06-01T00:00:00.000Z"^^<${X}dateTime>) } }`,
  'rows of 100 shares, counted by UNION': (i) => `SELECT ?s (COUNT(*) AS ?count) WHERE { GRAPH <${SM(5 * (i % 8))}> { ${ofCg(5 * (i % 8)).slice(0, 100).map((a) => `{ <urn:dkg:share:op-${a.n}> ?p ?o BIND(<urn:dkg:share:op-${a.n}> AS ?s) }`).join(' UNION ')} } } GROUP BY ?s`,
  'where do these roots live': (i) => `SELECT DISTINCT ?g ?root WHERE { VALUES ?root { ${V(ofCg(5 * (i % 8)).slice(0, 50).map((a) => `urn:dkg:entity:${a.n}:0`))} } GRAPH ?g { ?root ?rootPredicate ?rootObject } FILTER(?g = <${sharedOf(5 * (i % 8))}> || STRSTARTS(STR(?g), CONCAT(STR(<${sharedOf(5 * (i % 8))}>), "/"))) }`,
  'rows of fresh roots, page': (i) => { const a = at(big, i); return `SELECT DISTINCT ?s ?p ?o WHERE { VALUES ?rootText { ${Array.from({ length: 20 }, (_, k) => `"urn:dkg:entity:${a.n}:${k * 5}"`).join(' ')} } { GRAPH <${a.graph}> { ?s ?p ?o } FILTER(isIRI(?s)) BIND(IF(CONTAINS(STR(?s), "/.well-known/genid/"), STRBEFORE(STR(?s), "/.well-known/genid/"), STR(?s)) AS ?rootText) } } ORDER BY ?s ?p ?o OFFSET 0 LIMIT 500`; },
  'roots named in shared metadata': (i) => `SELECT DISTINCT ?root WHERE { GRAPH <${SM(5 * (i % 8))}> { ?op <${TYPE}> <${D}WorkspaceOperation> ; <${D}publishedAt> ?ts ; <${D}rootEntity> ?root . FILTER(?ts >= "2026-06-01T00:00:00.000Z"^^<${X}dateTime>) } }`,
  'roots that other operations name': (i) => `SELECT ?re ?named WHERE { VALUES ?re { ${V(ofCg(5 * (i % 8)).slice(0, 50).map((a) => `urn:dkg:entity:${a.n}:0`))} } BIND(EXISTS { GRAPH <${SM(5 * (i % 8))}> { ?op <${D}rootEntity> ?re } FILTER(?op NOT IN (${ofCg(5 * (i % 8)).slice(0, 25).map((a) => `<urn:dkg:share:op-${a.n}>`).join(', ')})) } AS ?named) }`,
  'changes since a batch, 40 graphs': (i) => { const c = i % CGS, l = ofCg(c).filter((a) => a.rows < 300).slice(0, 40); return `PREFIX xsd: <${X}> SELECT ?g ?s ?p ?o WHERE { VALUES ?g { ${V(l.map((a) => a.graph))} } GRAPH ?g { ?s ?p ?o } OPTIONAL { { SELECT ?deltaRoot ?deltaGraph ?deltaBid WHERE { VALUES ?deltaMg { <${M(c)}> } GRAPH ?deltaMg { { ?deltaKa <${D}partOf> ?deltaUal ; <${D}rootEntity> ?deltaRoot . { ?deltaUal <${D}batchId> ?deltaBid } UNION { ?deltaKa <${D}batchId> ?deltaBid } } UNION { ?deltaKa <${D}rootEntity> ?deltaRoot ; <${D}batchId> ?deltaBid . } UNION { ?deltaKa <${D}assertionGraph> ?deltaGraph ; <${D}batchId> ?deltaBid . } FILTER(REGEX(STR(?deltaBid), "^-?\\\\d+$")) } } } FILTER(IF(BOUND(?deltaGraph), sameTerm(?g, ?deltaGraph), sameTerm(?s, ?deltaRoot) || STRSTARTS(STR(?s), CONCAT(STR(?deltaRoot), "/.well-known/genid/")))) BIND(xsd:integer(STR(?deltaBid)) AS ?deltaBatch) } } GROUP BY ?g ?s ?p ?o HAVING(COUNT(?deltaBatch) = 0 || MAX(?deltaBatch) > 500) ORDER BY ?g ?s ?p ?o OFFSET 0 LIMIT 500`; },
  'is a context graph known': (i) => `ASK { GRAPH <did:dkg:context-graph:ontology> { { <${cg(i % CGS)}> <${TYPE}> <${D}Nothing> . } UNION { <${cg(i % CGS)}> <${D}registrationStatus> ?status . } } }`,
  'graphs, sub-graphs and children of one context graph': (i) => { const r = cg(i % CGS); return `SELECT DISTINCT ?graph ?name ?assertionGraph ?ctxGraph WHERE { { GRAPH ?graph {} FILTER EXISTS { SELECT ?graph WHERE { GRAPH ?graph { ?s ?p ?o } } LIMIT 1 } FILTER(?graph = <${r}> || STRSTARTS(STR(?graph), "${r}/")) } UNION { GRAPH <${M(i % CGS)}> { ?sg <${TYPE}> <${D}SubGraph> ; <${S}name> ?name } } UNION { GRAPH <${M(i % CGS)}> { ?l <${D}assertionGraph> ?assertionGraph ; <${D}memoryLayer> ?ml } } UNION { GRAPH ?g { ?ctxGraph <${TYPE}> <${D}ContextGraph> . } FILTER(STR(?g) = CONCAT(STR(?ctxGraph), "/_meta")) FILTER(STRSTARTS(STR(?ctxGraph), "${r}/")) } }`; },
  'share head and its operation': (i) => { const a = at(assets.filter((x) => x.shared), i), h = `<${ual(a.n)}/head>`; return `SELECT ?s ?p ?o WHERE { GRAPH <${SM(a.c)}> { { ${h} ?p ?o . BIND(${h} AS ?s) } UNION { ${h} <${D}shareOperationId> ?id . ?op <${D}shareOperationId> ?id ; ?p ?o . BIND(?op AS ?s) } } }`; },
  'confirmed version with OPTIONAL': (i) => { const a = at(mid, i); return `SELECT ?root ?version WHERE { GRAPH <${M(a.c)}> { <${ual(a.n)}> <${D}status> "confirmed" . OPTIONAL { <${ual(a.n)}> <${D}merkleRoot> ?root } OPTIONAL { <${ual(a.n)}> <${D}assertionVersion> ?version } } }`; },
  'owner of a share with OPTIONAL and COALESCE': (i) => { const l = ofCg(5 * (i % 8)).slice(0, 20); return `SELECT DISTINCT ?entity ?creator WHERE { GRAPH <${SM(5 * (i % 8))}> { VALUES ?entity { ${V(l.map((a) => `urn:dkg:entity:${a.n}:0`))} } ?op <${D}rootEntity> ?entity . OPTIONAL { ?op <${D}shareOperationId> ?pidField } OPTIONAL { ?op <http://www.w3.org/ns/prov#wasAttributedTo> ?attrField . FILTER(isLiteral(?attrField)) } BIND(COALESCE(?pidField, ?attrField) AS ?creator) FILTER(BOUND(?creator)) } }`; },
  'asset by its batch number': (i) => { const a = at(mid, i); return `SELECT ?ual WHERE { GRAPH <${M(a.c)}> { ?ual <${D}batchId> ${xsd(a.n, 'integer')} } } LIMIT 1`; },
  'next jobs of the publish queue': (i) => `SELECT ?payload ?retry WHERE { GRAPH <urn:dkg:publisher:control> { { ?job <${D}jobStatus> "failed" ; <${D}nextRetryAt> ?nextRetryAt ; <${D}payload> ?payload . FILTER (?nextRetryAt <= ${1767000000000 + 200000 + i * 1000}) BIND(true AS ?retry) } UNION { { SELECT ?payload WHERE { ?job <${D}jobStatus> "accepted" ; <${D}acceptedAt> ?acceptedAt ; <${D}payload> ?payload . } ORDER BY ?acceptedAt LIMIT 1 } } } }`,
  'next accepted job': () => `SELECT ?payload WHERE { GRAPH <urn:dkg:publisher:control> { ?job <${D}jobStatus> "accepted" ; <${D}acceptedAt> ?acceptedAt ; <${D}payload> ?payload } } ORDER BY ?acceptedAt LIMIT 10`,
  'jobs without a key, NOT EXISTS': () => `SELECT ?payload ?status WHERE { GRAPH <urn:dkg:publisher:control> { ?job <${D}jobStatus> ?status ; <${D}payload> ?payload . FILTER NOT EXISTS { ?job <${D}lifecycleKey> ?lifecycleKey } } }`,
  'jobs of five states with VALUES': () => `SELECT ?payload ?status WHERE { GRAPH <urn:dkg:publisher:control> { VALUES ?status { "claimed" "validated" "broadcast" "included" "failed" } ?job <${D}jobStatus> ?status ; <${D}payload> ?payload . } }`,
  // What users ask of a context graph, in the forms that the node sends.
  'user: entity by name over 250 graphs, UNION': (i) => { const l = ofCg(i % CGS); return `SELECT ?s ?name ?price WHERE { ${l.map((a) => `{ GRAPH <${a.graph}> { ?s a <${S}Product> ; <${S}name> ?name ; <${S}price> ?price . FILTER(CONTAINS(?name, " ${l[7].n}-1")) } }`).join(' UNION ')} } LIMIT 50`; },
  'user: join over 250 graphs, VALUES': (i) => `SELECT ?s ?name ?parent WHERE { VALUES ?g { ${V(ofCg(i % CGS).map((a) => a.graph))} } GRAPH ?g { ?s <${S}isPartOf> ?parent ; <${S}name> ?name . ?parent a <${S}Observation> . FILTER(?s != ?parent) } } LIMIT 200`,
  'user: join over 250 graphs, FROM': (i) => `SELECT ?s ?name ?pname ${ofCg(i % CGS).map((a) => `FROM <${a.graph}>`).join(' ')} WHERE { ?s <${S}isPartOf> ?parent ; <${S}name> ?name ; a <${S}Person> . ?parent <${S}name> ?pname . OPTIONAL { ?s <${S}description> ?d . FILTER(LANG(?d) = "en") } } LIMIT 200`,
  'user: OPTIONAL and FILTER in one graph of 100,000': () => `SELECT ?s ?name ?d ?pp WHERE { GRAPH <${G100}> { ?s a <${S}Product> ; <${S}name> ?name . OPTIONAL { ?s <${S}isPartOf> ?p . ?p <${S}price> ?pp } OPTIONAL { ?s <${S}description> ?d . FILTER(LANG(?d) = "en") } FILTER(CONTAINS(?name, "river")) } }`,
  'user: entities without a child, NOT EXISTS, 20,000 rows': () => `SELECT ?s WHERE { GRAPH <${G20}> { ?s a <${S}Thing> . FILTER NOT EXISTS { ?c <${S}isPartOf> ?s . FILTER(?c != ?s) } } }`,
  'user: MINUS, 20,000 rows': () => `SELECT ?s WHERE { GRAPH <${G20}> { ?s a <${S}Thing> . MINUS { ?c <${S}isPartOf> ?s ; a <${S}Person> } } }`,
  'user: sum by type, 100,000 rows': () => `SELECT ?t (COUNT(?s) AS ?n) (AVG(?price) AS ?mean) WHERE { GRAPH <${G100}> { ?s a ?t ; <${S}price> ?price } } GROUP BY ?t`,
  'user: three steps up, 20,000 rows': () => `SELECT ?s ?c WHERE { GRAPH <${G20}> { ?s a <${S}Person> ; <${S}isPartOf> ?a . ?a <${S}isPartOf> ?b . ?b <${S}isPartOf> ?c . ?c <${S}position> ?n . FILTER(?n > 1) } }`,
  'user: newest 20 by date, 100,000 rows': () => `SELECT ?s ?d WHERE { GRAPH <${G100}> { ?s <${S}dateCreated> ?d } } ORDER BY DESC(?d) LIMIT 20`,
  'user: sub-select with a limit, then details': () => `SELECT ?s ?p ?o WHERE { GRAPH <${G100}> { { SELECT ?s WHERE { ?s a <${S}Observation> } LIMIT 100 } ?s ?p ?o } }`,
  'user: facts of one entity anywhere': (i) => `SELECT ?g ?p ?o WHERE { GRAPH ?g { <urn:dkg:entity:${at(mid, i).n}:1> ?p ?o } }`,
  'user: who points to an entity, any graph': (i) => `SELECT ?g ?s ?p WHERE { GRAPH ?g { ?s ?p <urn:dkg:entity:${at(mid, i).n}:1> } }`,
};
const ask = async (s, q) => { const [t, accept] = Array.isArray(q) ? [q[0], NQUADS] : [q, JSON_ROWS]; const b = performance.now(); const body = await s.query(t, accept); return [performance.now() - b, body]; };
const rowsKey = (body, quads) => { const l = quads ? body.toString().split('\n').filter(Boolean) : (JSON.parse(body).results?.bindings ?? [JSON.parse(body).boolean]).map((r) => JSON.stringify(Object.entries(r).sort())); return [l.length, createHash('sha256').update([...l].sort().join('\n')).digest('hex')]; };
const table = [];
const tryOne = async (v, q) => { const b = performance.now(); try { const [t, body] = await ask(servers[v], q); rowsKey(body, Array.isArray(q)); return { t, body }; } catch (error) { return { t: performance.now() - b, no: error.message.slice(0, 100) }; } };
for (const [at0, [name, make]] of Object.entries(Q).entries()) {
  if (PART && (PART === 'writes' || at0 % 4 !== Number(PART))) continue;
  if (ONLY && !ONLY.test(name)) continue;
  { const first = {}; for (const v of versions) first[v] = await tryOne(v, make(0)); if (first[OLD].no || first[NEW].no) { say(`NO ANSWER ${name}: ${versions.map((v) => `${v} ${first[v].no ? `none after ${f(first[v].t)} ms (${first[v].no})` : `answers in ${f(first[v].t)} ms`}`).join(', ')}`); continue; } }
  const ms = { [OLD]: [], [NEW]: [] }; let rows = 0, other = 0, wrong = '';
  try {
    // First once for each, so that both have the pages in memory, and compare the answers.
    let slow = 0; for (let i = 0; i < 4; i++) { const got = {}; for (const v of versions) { const [t, body] = await ask(servers[v], make(i)); slow = Math.max(slow, t); got[v] = rowsKey(body, Array.isArray(make(i))); } rows = got[OLD][0]; if (got[OLD][1] !== got[NEW][1]) { other++; wrong = `${got[OLD][0]} and ${got[NEW][0]} rows`; } if (slow > 20_000) break; }
    const turns = slow > 5000 ? 3 : slow > 500 ? 7 : slow > 100 ? 15 : slow > 20 ? 30 : 100;
    for (let i = 0; i < turns; i++) for (const v of i % 2 ? versions : [...versions].reverse()) ms[v].push((await ask(servers[v], make(i % 20)))[0]);
    const a = middle(ms[OLD]), b = middle(ms[NEW]), range = (l) => { const s = [...l].sort((x, y) => x - y); return `${f(s[Math.floor(s.length * 0.1)])}-${f(s[Math.floor(s.length * 0.9)])}`; };
    table.push({ name, a, b }); const sorted = /ORDER BY/.test(String(make(0)));
    say(`${b > a * 1.1 ? 'SLOWER ' : b < a / 1.1 ? 'faster ' : '       '}${name} | ${rows} rows | ${f(a)} (${range(ms[OLD])}) | ${f(b)} (${range(ms[NEW])}) | ${(b / a).toFixed(2)} | ${turns}${other ? ` | OTHER ROWS in ${other} of 4: ${wrong}${/LIMIT/.test(String(make(0))) && !sorted ? ' (a limit without an order)' : ''}` : ''}`);
  } catch (error) { say(`FAILED ${name}: ${error.message.slice(0, 200)}`); }
}
for (const v of [OLD, NEW]) { const m = servers[v].memory(); say(`memory after the questions ${v}: ${m.now} MB (own ${m.own}), at most ${m.most} MB`); }
if (PART && PART !== 'writes') { say('speed: done'); process.exit(0); }
// Writes, each kind in turns, always on both stores.
const fresh = (g, a, n, salt) => `GRAPH <${g}> { ${[...rowsOf(a, n, salt)].join(' .\n')} . }`, W = {
  'insert 1 row': (i) => [`INSERT DATA { ${fresh(`urn:w:1:${i}`, assets[i], 1, 5)} }`], 'insert 100 rows': (i) => [`INSERT DATA { ${fresh(`urn:w:100:${i}`, assets[i], 100, 5)} }`], 'insert 5,000 rows': (i) => [`INSERT DATA { ${fresh(`urn:w:5000:${i}`, assets[i], 5000, 5)} }`],
  'load 5,000 rows': (i) => Buffer.from([...rowsOf(assets[i], 5000, 6)].map((r) => `${r} <urn:w:load:${i}> .\n`).join('')),
  'insert 1 row into the graph of 100,000': (i) => [`INSERT DATA { GRAPH <${G100}> { <urn:w:x${i}> <${S}name> "x ${i}" } }`],
  'delete 20 named rows': (i) => [`DELETE DATA { ${fresh(`urn:w:100:${i}`, assets[i], 20, 5)} }`],
  'new value for one property': (i) => { const a = at(mid, i); return [`DELETE { GRAPH <${M(a.c)}> { <${ual(a.n)}> <${D}merkleRoot> ?oldRoot } } INSERT { GRAPH <${M(a.c)}> { <${ual(a.n)}> <${D}merkleRoot> "0x${i}" } } WHERE { GRAPH <${M(a.c)}> { OPTIONAL { <${ual(a.n)}> <${D}merkleRoot> ?oldRoot } } }`]; },
  'replace an asset and its metadata': (i) => { const a = big[i % big.length], g = a.graph; return [`DROP SILENT GRAPH <${g}>;\nDELETE WHERE { GRAPH <${M(a.c)}> { <${ual(a.n)}> ?p ?o } };\nINSERT DATA { ${fresh(g, a, a.rows, 7)} GRAPH <${M(a.c)}> { ${[...metaRows(a)].join(' .\n')} . } }`]; },
  'replace a graph through a MOVE': (i) => { const a = big[(i + 60) % big.length]; return [`DROP SILENT GRAPH <urn:staging:${i}>;\nINSERT DATA { ${fresh(`urn:staging:${i}`, a, a.rows, 8)} };\nMOVE GRAPH <urn:staging:${i}> TO GRAPH <${a.graph}>`]; },
  'copy 20 graphs into one': (i) => [`INSERT { GRAPH <urn:read:${i}> { ?s ?p ?o } } WHERE { VALUES ?g { ${V(some(mid, i, 20).map((a) => a.graph))} } GRAPH ?g { ?s ?p ?o } }`],
  'take a graph out of the copy unless another holds it': (i) => { const a = some(mid, i, 20)[4]; return [`DELETE { GRAPH <urn:read:${i}> { ?s ?p ?o } } WHERE { GRAPH <${a.graph}> { ?s ?p ?o } FILTER NOT EXISTS { GRAPH ?h { ?s ?p ?o } FILTER(?h NOT IN (<${a.graph}>, <urn:read:${i}>) && STRSTARTS(STR(?h), "${cg(a.c)}/_verifiable_memory/")) } }`]; },
  'delete by subject prefix': (i) => { const a = big[(i + 120) % big.length]; return [`DELETE { GRAPH <${a.graph}> { ?s ?p ?o } } WHERE { GRAPH <${a.graph}> { ?s ?p ?o . FILTER(STRSTARTS(STR(?s), "urn:dkg:entity:${a.n}:1")) } }`]; },
  'drop a graph of 300 rows': (i) => [`DROP SILENT GRAPH <${mid[(i * 3 + 200) % mid.length].graph}>`], 'drop a graph of 5,000 rows': (i) => [`DROP SILENT GRAPH <urn:w:5000:${i}>`], 'drop a graph of 20,000 rows': (i) => (i < 4 ? [`DROP SILENT GRAPH <${assets.at(-1 - i).graph}>`] : null), 'drop a graph of 100,000 rows': (i) => (i < 3 ? [`DROP SILENT GRAPH <${assets.at(-5 - i).graph}>`] : null),
};
for (const [name, make] of Object.entries(W)) {
  const ms = { [OLD]: [], [NEW]: [] };
  try {
    for (let i = 0; i < 40; i++) { const w = make(i); if (!w) break; for (const v of i % 2 ? versions : [...versions].reverse()) { const t = performance.now(); await (Buffer.isBuffer(w) ? servers[v].load(w) : servers[v].update(w[0])); ms[v].push(performance.now() - t); } }
    const a = middle(ms[OLD]), b = middle(ms[NEW]), range = (l) => { const s = [...l].sort((x, y) => x - y); return `${f(s[Math.floor(s.length * 0.1)])}-${f(s[Math.floor(s.length * 0.9)])}`; };
    say(`${b > a * 1.1 ? 'SLOWER ' : b < a / 1.1 ? 'faster ' : '       '}write: ${name} | ${f(a)} (${range(ms[OLD])}) | ${f(b)} (${range(ms[NEW])}) | ${(b / a).toFixed(2)} | ${ms[OLD].length}`);
  } catch (error) { say(`FAILED write ${name}: ${error.message.slice(0, 200)}`); }
}
const totals = {}; for (const v of [OLD, NEW]) { const b = await servers[v].query('SELECT ?g (COUNT(*) AS ?c) WHERE { GRAPH ?g { ?s ?p ?o } } GROUP BY ?g'); totals[v] = rowsKey(b, false); const m = servers[v].memory(); say(`memory after the writes ${v}: ${m.now} MB (own ${m.own}), at most ${m.most} MB`); }
say(`after the writes both stores hold the same number of rows in every graph: ${totals[OLD][1] === totals[NEW][1]} (${totals[OLD][0]} graphs)`);
// Eight at the same time, as when several members ask.
for (const name of ['whole graph, 300 rows', 'list of 20 named assets with OPTIONAL', '20 graphs in one answer', 'page of 256, sixth, 1,500 to 2,000 rows']) {
  const ms = { [OLD]: [], [NEW]: [] };
  for (let turn = 0; turn < 5; turn++) for (const v of turn % 2 ? versions : [...versions].reverse()) { let n = 0; const t = performance.now(); await Promise.all(Array.from({ length: 8 }, async () => { while (n < 240) await ask(servers[v], Q[name](n++ % 20)); })); ms[v].push(240_000 / (performance.now() - t)); }
  say(`eight at once: ${name} | ${Math.round(middle(ms[OLD]))} a second (${Math.round(Math.min(...ms[OLD]))}-${Math.round(Math.max(...ms[OLD]))}) | ${Math.round(middle(ms[NEW]))} a second (${Math.round(Math.min(...ms[NEW]))}-${Math.round(Math.max(...ms[NEW]))}) | ${(middle(ms[OLD]) / middle(ms[NEW])).toFixed(2)}`);
}
for (const v of [OLD, NEW]) await servers[v].stop(); say('speed: done');
