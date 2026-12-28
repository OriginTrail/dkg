// What the read-graph suite (scripts/devnet-test-read-graphs.mjs) calculates
// itself: the rows a context graph has to answer with, the settings of a node,
// and what a check of the read graphs says.

const MADE_BY = 'https://schema.org/manufacturer', NAME = 'https://schema.org/name';
export const LAYERS = { 'verifiable-memory': 'vm', 'shared-working-memory': 'swm' };

/** A statement about a product: who made it. */
export const made = (product, maker) => ({ s: product, p: MADE_BY, o: maker });
/** A statement about a maker: its name. */
export const named = (maker, name) => ({ s: maker, p: NAME, o: name });
/** A statement as one line, the form in which rows are compared and shown. */
export const line = ({ s, p, o }) => `${s} ${p === NAME ? 'is named' : 'made by'} ${o}`;

/** The rows of the join: every product with the names of its maker, as often as the statements give them. */
const joined = facts => facts.filter(({ p }) => p === MADE_BY)
  .flatMap(product => facts.filter(({ s, p }) => p === NAME && s === product.o).map(maker => `${product.s} from ${maker.o}`));
const distinct = facts => [...new Map(facts.map(fact => [line(fact), fact])).values()];

/**
 * The assets a context graph should hold, and the rows its views should give.
 * Every subject begins with `prefix`, so that several scenes fit into one graph.
 */
export function createScene(prefix) {
  const assets = new Map();
  const term = ({ p, o }) => (p === NAME ? JSON.stringify(o) : `<${prefix}${o}>`);
  /** The assets of a layer: of one sub-graph, or without a name of the whole graph, its sub-graphs included. */
  const held = (layer, part) => [...assets.values()].filter(asset => asset.layer === layer && (part === undefined || asset.part === part));
  return {
    /** An asset is in one layer, and a new version replaces the one before. */
    put(name, layer, facts, part) { assets.set(name, { layer, facts, part }); },
    /** The rows of the two questions: a merged answer has each once, a per-asset answer joins only inside an asset. */
    expected(layer, semantics, part) {
      const own = held(layer, part), all = distinct(own.flatMap(({ facts }) => facts));
      return { statements: all.map(line), joined: semantics === 'merged' ? joined(all) : [...new Set(own.flatMap(({ facts }) => joined(facts)))] };
    },
    questions: {
      // sparql-scan-allow: R1 -- asked through the node's query API for one context graph that holds this scene only
      statements: `SELECT ?s ?p ?o WHERE { ?s ?p ?o . FILTER(?p IN (<${MADE_BY}>, <${NAME}>) && STRSTARTS(STR(?s), "${prefix}")) }`,
      joined: `SELECT ?product ?name WHERE { ?product <${MADE_BY}> ?maker . ?maker <${NAME}> ?name . FILTER(STRSTARTS(STR(?product), "${prefix}")) }`,
    },
    /** The rows of a node's answer to one of the two questions, in the form of `expected`. */
    read(question, rows) {
      const short = cell => String(cell?.value ?? cell ?? '').replace(/^<|>$/g, '').replace(/^"|"$/g, '').replace(prefix, '');
      return rows.map(row => (question === 'joined' ? `${short(row.product)} from ${short(row.name)}` : line({ s: short(row.s), p: short(row.p), o: short(row.o) })));
    },
    quads: facts => facts.map(fact => ({ subject: `${prefix}${fact.s}`, predicate: fact.p, object: fact.p === NAME ? JSON.stringify(fact.o) : `${prefix}${fact.o}`, graph: '' })),
    /** A statement as SPARQL has it. */
    triple: fact => `<${prefix}${fact.s}> <${fact.p}> ${term(fact)}`,
  };
}

/**
 * How an answer differs from the calculated rows; '' when it doesn't. With
 * `copies` a row that comes twice counts as one too many, which a merged answer
 * must not have.
 */
export function difference(expected, got, { copies = false } = {}) {
  const rows = copies ? [...got] : [...new Set(got)];
  const missing = expected.filter(row => {
    const at = rows.indexOf(row);
    if (at >= 0) rows.splice(at, 1);
    return at < 0;
  });
  return [missing.length ? `missing [${missing.join('; ')}]` : '', rows.length ? `too many [${rows.join('; ')}]` : ''].filter(Boolean).join(', ');
}

/** A node's settings with this mode for both layers of the context graphs, and everything else as it was. */
export function withReadGraphs(config, contextGraphIds, mode) {
  const layers = Object.fromEntries(Object.keys(LAYERS).map(layer => [layer, mode]));
  const readGraphs = config.query?.readGraphs;
  return { ...config, query: { ...config.query, readGraphs: { ...readGraphs,
    contextGraphs: { ...readGraphs?.contextGraphs, ...Object.fromEntries(contextGraphIds.map(id => [id, { layers }])) } } } };
}

/** A node's settings with the `query` section it had before, or none. */
export function withQuery(config, query) {
  return Object.fromEntries(Object.entries({ ...config, query }).filter(([key, value]) => key !== 'query' || value !== undefined));
}

/**
 * What `dkg store read-graphs check --json` found: { ok } when every wanted read
 * graph is consistent, { mismatches } with the ones that are not. A read graph
 * that is not in the answer, or that was not compared, is never a good one.
 */
export function checkVerdict({ status, json }, wanted) {
  if (!Array.isArray(json?.results)) return { ok: false, mismatches: [], why: `no answer (exit ${status})` };
  const mismatches = json.results.filter(({ outcome }) => outcome === 'mismatch');
  if (status !== (mismatches.length > 0 ? 1 : 0)) throw new Error(`the check exits ${status} with ${mismatches.length} mismatches`);
  const outcomes = wanted.map(readGraph => json.results.find(result => result.readGraph === readGraph)?.outcome ?? 'not checked');
  return { ok: mismatches.length === 0 && outcomes.length > 0 && outcomes.every(outcome => outcome === 'consistent'), mismatches,
    why: wanted.map((readGraph, at) => `${outcomes[at]} ${readGraph}`).join(', ') || 'nothing to check' };
}

/**
 * Whether a node's log says that it took a read graph out of service during its
 * stop, because its store had already ended. `log` begins before that stop.
 */
export function markedWhileStopping(log, readGraph) {
  const stop = log.split('] Shutting down...')[1]?.split('] Starting DKG ')[0] ?? '';
  return stop.split('\n').some(text => text.startsWith('[read-graph] Marked dirty, to be rebuilt (the store went back to an earlier state): ') && text.includes(`<${readGraph}>`));
}

/** Where the store of a devnet node takes updates. */
export function storeUpdateUrl({ backend, options } = {}) {
  const url = { blazegraph: options?.url, 'sparql-http': options?.updateEndpoint,
    'oxigraph-server': options?.port && `http://127.0.0.1:${options.port}/update` }[backend];
  if (!url || !['127.0.0.1', 'localhost'].includes(new URL(url).hostname)) throw new Error(`no local update address for a ${backend} store`);
  return url;
}
