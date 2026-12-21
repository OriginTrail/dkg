import { Store, literal, namedNode } from 'oxigraph';
import { prepareSparql, prepareSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';
import { parseTriplesBlock } from '../../packages/query/src/sparql-triples-block.js';
import type { Filters } from './contracts.js';
import type { SearchPrototype } from './host.js';
import { NS, TYPE } from './rdf.js';
import { digest } from './search-index.js';

/** Structural AST for the prototype subset: one sole top-level registered SERVICE. */
export function parseSearchQuery(source: string) {
  if (Buffer.byteLength(source) > 16384) throw new Error('QUERY_TOO_LARGE');
  const lexical = prepareSparql(source);
  if (lexical.status !== 'valid' || lexical.unterminated) throw new Error('INVALID_QUERY');
  const scope = prepareSparqlQuery(lexical);
  if (scope.operation !== 'SELECT' || !scope.where || scope.hasDatasetClause || scope.hasGraphClause)
    throw new Error('UNSUPPORTED_QUERY');
  const t = lexical.tokens,
    start = scope.where.openingTokenIndex + 1,
    end = scope.where.closingTokenIndex;
  if (
    t.filter((x) => x.kind === 'word' && x.upper === 'SERVICE').length !== 1 ||
    t[start]?.kind !== 'word' ||
    (t[start] as { logicalValue: string }).logicalValue.toUpperCase() !== 'SERVICE' ||
    t[start + 1]?.kind !== 'iri' ||
    (t[start + 1] as { logicalValue: string }).logicalValue !== 'urn:dkg:search' ||
    t[start + 2]?.raw !== '{' ||
    t[end - 1]?.raw !== '}'
  )
    throw new Error('UNSUPPORTED_SEARCH_SERVICE');
  const triples = parseTriplesBlock(scope, start + 3, end - 1, {
    fresh: () => {
      throw new Error('BLANK_NODE_NOT_SUPPORTED');
    },
    labels: new Map(),
  });
  const prefix = t
    .slice(0, lexical.prologue.endTokenIndex)
    .map((x) => x.raw)
    .join(' ');
  const evaluator = new Store();
  const term = (raw: string) => {
    const rows = evaluator.query(`${prefix} SELECT (${raw} AS ?v) WHERE {}`) as Array<
      Map<string, { termType: string; value: string }>
    >;
    if (!rows[0]?.get('v')) throw new Error('INVALID_TERM');
    return rows[0].get('v')!;
  };
  const ast = triples.map((triple) => {
    if (triple.verb.kind !== 'link') throw new Error('SEARCH_PROPERTY_PATH_NOT_SUPPORTED');
    return { subject: triple.subject, predicate: term(triple.verb.iri).value, object: triple.object };
  });
  const root = ast.find(
    (row) => row.predicate === TYPE && term(row.object).value === NS + 'Request',
  )?.subject;
  if (!root || !/^\?[a-zA-Z_][a-zA-Z0-9_]*$/.test(root)) throw new Error('INVALID_SEARCH_REQUEST');
  const values = (name: string) =>
    ast.filter((row) => row.subject === root && row.predicate === NS + name).map((row) => row.object);
  const single = (name: string) => {
    const rows = values(name);
    if (rows.length !== 1) throw new Error('MISSING_OR_DUPLICATE_' + name);
    return rows[0];
  };
  const hit = single('result');
  if (!/^\?[a-zA-Z_][a-zA-Z0-9_]*$/.test(hit) || hit === root) throw new Error('INVALID_HIT_VARIABLE');
  const text = term(single('text')),
    id = term(single('requestId')),
    profile = term(single('profile')),
    limit = term(single('limit'));
  if (
    text.termType !== 'Literal' ||
    id.termType !== 'Literal' ||
    profile.termType !== 'NamedNode' ||
    !/^\d+$/.test(limit.value)
  )
    throw new Error('INVALID_SEARCH_ARGUMENT');
  const filters: Filters = {};
  const mapping = {
    task: 'tasks',
    inputType: 'inputTypes',
    outputType: 'outputTypes',
    languageTag: 'languages',
    serviceKind: 'serviceKinds',
    sellerFilter: 'sellers',
  } as const;
  for (const [predicate, key] of Object.entries(mapping)) {
    const raw = values(predicate);
    if (raw.length)
      filters[key] = raw.map((value) => {
        const parsed = term(value);
        const expected = ['languageTag', 'serviceKind'].includes(predicate) ? 'Literal' : 'NamedNode';
        if (parsed.termType !== expected) throw new Error('INVALID_FILTER_TERM');
        return parsed.value;
      });
  }
  const fields = new Map<string, string>([
    [root, 'request'],
    [hit, 'hit'],
  ]);
  const bind = (variable: string, field: string) => {
    if (fields.has(variable) && fields.get(variable) !== field)
      throw new Error('CONFLICTING_OUTPUT_VARIABLE');
    fields.set(variable, field);
  };
  const rootAllowed = new Set([
    TYPE,
    ...[
      'text',
      'requestId',
      'profile',
      'limit',
      'result',
      'execution',
      'partial',
      ...Object.keys(mapping),
    ].map((k) => NS + k),
  ]);
  const hitFields = new Set(['serviceId', 'seller', 'label', 'score']);
  for (const row of ast) {
    if (row.subject === root) {
      if (!rootAllowed.has(row.predicate)) throw new Error('UNKNOWN_REQUEST_PREDICATE');
      if ([NS + 'execution', NS + 'partial'].includes(row.predicate))
        bind(row.object, row.predicate.slice(NS.length));
    } else if (
      row.subject === hit &&
      row.predicate.startsWith(NS) &&
      hitFields.has(row.predicate.slice(NS.length))
    ) {
      bind(row.object, row.predicate.slice(NS.length));
    } else throw new Error('UNSUPPORTED_SEARCH_PATTERN');
  }
  if ([...fields.keys()].some((k) => !/^\?[a-zA-Z_][a-zA-Z0-9_]*$/.test(k)))
    throw new Error('EXPECTED_OUTPUT_VARIABLE');
  const head = t
    .slice(0, scope.where.openingTokenIndex)
    .map((x) => x.raw)
    .join(' ');
  const tail = t
    .slice(scope.where.closingTokenIndex + 1)
    .map((x) => x.raw)
    .join(' ');
  const selection = t.slice(lexical.prologue.endTokenIndex + 1, scope.where.openingTokenIndex);
  if (
    selection.some(
      (x) =>
        x.kind !== 'variable' &&
        !(x.kind === 'word' && ['WHERE', 'DISTINCT'].includes(x.upper)) &&
        !(x.kind === 'symbol' && x.raw === '*'),
    )
  )
    throw new Error('UNSUPPORTED_PROJECTION');
  if (
    t
      .slice(scope.where.closingTokenIndex + 1)
      .some(
        (x) =>
          x.kind !== 'variable' &&
          !(x.kind === 'word' && ['ORDER', 'BY', 'ASC', 'DESC', 'LIMIT', 'OFFSET'].includes(x.upper)) &&
          !(x.kind === 'number' && /^\d+$/.test(x.raw)) &&
          !(x.kind === 'symbol' && ['(', ')'].includes(x.raw)),
      )
  )
    throw new Error('UNSUPPORTED_MODIFIER');
  const variables = [...fields.keys()];
  const serialize = (rows: string[][]) =>
    `${head} { VALUES (${variables.join(' ')}) { ${rows.map((row) => '(' + row.join(' ') + ')').join(' ')} } } ${tail}`;
  // Parse the entire rewritten query before any invocation. No original SERVICE reaches storage.
  evaluator.query(serialize([]));
  return {
    requestId: id.value,
    profileIri: profile.value,
    request: { text: text.value, filters, limit: Number(limit.value) },
    fields,
    serialize,
  };
}
export async function executeSearchQuery(app: SearchPrototype, source: string) {
  const query = parseSearchQuery(source);
  if (query.profileIri !== app.profile.iri) throw new Error('PROFILE_NOT_APPROVED');
  const execution = await app.search(query.requestId, query.request, digest(source));
  const result = execution.result as {
    status: string;
    hits: Array<Record<string, unknown>>;
    executionIri: string;
    partial: boolean;
  };
  const rows =
    result.status === 'succeeded'
      ? result.hits.map((hit, i) =>
          [...query.fields.values()].map((field) => {
            if (field === 'request')
              return namedNode('urn:prototype:request:' + encodeURIComponent(query.requestId)).toString();
            if (field === 'hit') return namedNode('urn:prototype:hit:' + i).toString();
            if (field === 'execution') return namedNode(result.executionIri).toString();
            if (field === 'partial')
              return literal(
                String(result.partial),
                namedNode('http://www.w3.org/2001/XMLSchema#boolean'),
              ).toString();
            if (field === 'score')
              return literal(
                String(hit.score),
                namedNode('http://www.w3.org/2001/XMLSchema#double'),
              ).toString();
            return literal(String(hit[field])).toString();
          }),
        )
      : [];
  const bindings = new Store().query(query.serialize(rows)) as Array<Map<string, { value: string }>>;
  return {
    ...execution,
    bindings: bindings.map((row) => Object.fromEntries([...row].map(([name, term]) => [name, term.value]))),
  };
}
