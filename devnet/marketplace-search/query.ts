import { Store, type Term } from 'oxigraph';
import { prepareSparql, prepareSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';
import { parseTriplesBlock } from '../../packages/query/src/sparql-triples-block.js';
import { validText, type SearchInput, type SearchResult } from './boundary.js';
import { at, decode, encode, GC, searchMapping, type Mapping } from './mapping.js';
import { digest, validateFilters } from './search-index.js';

/** Structural AST for the prototype subset: one sole top-level registered SERVICE. */
export function parseInvocation(source: string, mapping: Mapping) {
  if (Buffer.byteLength(source) > 16384) throw new Error('QUERY_TOO_LARGE');
  const lexical = prepareSparql(source);
  if (lexical.status !== 'valid' || lexical.unterminated) throw new Error('INVALID_QUERY');
  const scope = prepareSparqlQuery(lexical);
  if (
    lexical.tokens.some((x) => x.kind === 'word' && x.upper === 'BASE') ||
    scope.operation !== 'SELECT' ||
    !scope.where ||
    scope.hasDatasetClause ||
    scope.hasGraphClause
  )
    throw new Error('UNSUPPORTED_QUERY');
  const t = lexical.tokens,
    start = scope.where.openingTokenIndex + 1,
    end = scope.where.closingTokenIndex;
  if (
    t.filter((x) => x.kind === 'word' && x.upper === 'SERVICE').length !== 1 ||
    t[start]?.kind !== 'word' ||
    (t[start] as { logicalValue: string }).logicalValue.toUpperCase() !== 'SERVICE' ||
    t[start + 1]?.kind !== 'iri' ||
    (t[start + 1] as { logicalValue: string }).logicalValue !== 'urn:dkg:invoke' ||
    t[start + 2]?.raw !== '{' ||
    t[end - 1]?.raw !== '}'
  )
    throw new Error('UNSUPPORTED_SERVICE');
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
    const rows = evaluator.query(`${prefix} SELECT (${raw} AS ?v) WHERE {}`) as Array<Map<string, Term>>;
    if (!rows[0]?.get('v')) throw new Error('INVALID_TERM');
    return rows[0].get('v')!;
  };
  const ast = triples.map((triple) => {
    if (triple.verb.kind !== 'link') throw new Error('PROPERTY_PATH_NOT_SUPPORTED');
    return { subject: triple.subject, predicate: term(triple.verb.iri).value, object: triple.object };
  });
  const seen = new Set<string>(),
    fields = new Map<string, string>();
  const args: unknown[] = JSON.parse(mapping.template);
  let requestId = '';
  for (const { subject, predicate, object } of ast) {
    if (decode(term(subject), GC + 'Iri') !== mapping.operation) throw new Error('OPERATION_NOT_REGISTERED');
    const field = mapping.fields.get(predicate);
    if (seen.has(predicate) && !field?.repeated) throw new Error('DUPLICATE_PREDICATE');
    seen.add(predicate);
    if (predicate === GC + 'invocationId') {
      requestId = String(decode(term(object), 'http://www.w3.org/2001/XMLSchema#string')).toLowerCase();
      continue;
    }
    if (!field && predicate !== GC + 'execution') throw new Error('UNKNOWN_PREDICATE');
    if (!field || !mapping.inputs.has(predicate)) {
      if (!/^\?[a-zA-Z_][a-zA-Z0-9_]*$/.test(object)) throw new Error('EXPECTED_OUTPUT_VARIABLE');
      if (fields.has(object)) throw new Error('CONFLICTING_OUTPUT_VARIABLE');
      fields.set(object, predicate);
      continue;
    }
    const value = decode(term(object), field.codec);
    const dest = at(args, field.path.slice(0, -1)) as Record<string, unknown>;
    const key = field.path.at(-1)!;
    dest[key] = field.repeated ? [...new Set([...((dest[key] as string[]) ?? []), value])].sort() : value;
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId))
    throw new Error('INVALID_INVOCATION_ID');
  for (const key of mapping.inputs)
    if (mapping.fields.get(key)!.required && !seen.has(key)) throw new Error('MISSING_INPUT');
  if (![...fields.values()].some((p) => p !== GC + 'execution')) throw new Error('MISSING_RESULT');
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
      (x) => x.kind !== 'variable' && !(x.kind === 'word' && ['WHERE', 'DISTINCT'].includes(x.upper)),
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
  const referenced = [...selection, ...t.slice(scope.where.closingTokenIndex + 1)].filter(
    (x) => x.kind === 'variable',
  );
  if (!referenced.length || referenced.some((x) => !fields.has(x.raw))) throw new Error('UNKNOWN_VARIABLE');
  const variables = [...fields.keys()];
  const serialize = (rows: string[][]) =>
    `${head} { VALUES (${variables.join(' ')}) { ${rows.map((row) => '(' + row.join(' ') + ')').join(' ')} } } ${tail}`;
  // Parse the entire rewritten query before any invocation. No original SERVICE reaches storage.
  evaluator.query(serialize([]));
  const executionIri = 'urn:sr:execution:' + requestId;
  function materialize(root: unknown) {
    const items = at(root, mapping.rows);
    if (!Array.isArray(items) || items.length > mapping.maxRows) throw new Error('INVALID_ROW_COUNT');
    const rows = items.map((item) =>
      [...fields.values()].map((predicate) => {
        if (predicate === GC + 'execution') return encode(executionIri, GC + 'Iri');
        const field = mapping.fields.get(predicate)!;
        return encode(at(field.root ? root : item, field.path), field.codec);
      }),
    );
    const bindings = evaluator.query(serialize(rows)) as Array<Map<string, Term>>;
    return bindings.map((row) => Object.fromEntries([...row].map(([name, term]) => [name, term.value])));
  }
  return { args, requestId, executionIri, materialize };
}

export function parseSearchQuery(source: string) {
  const invocation = parseInvocation(source, searchMapping);
  const request = invocation.args[0] as SearchInput;
  // The guest has no ICU normalization. Normalize before both retrieval calls.
  request.text = request.text.normalize('NFC');
  validateFilters(request.filters);
  if (!validText(request.text) || request.limit < 1 || request.limit > searchMapping.maxRows)
    throw new Error('INVALID_REQUEST');
  return { ...invocation, request };
}

export async function executeSearchQuery<T extends { result: SearchResult; replayed: boolean }>(
  app: {
    profile: { iri: string };
    search(requestId: string, request: SearchInput, queryDigest: string): Promise<T>;
  },
  source: string,
) {
  const query = parseSearchQuery(source);
  if (searchMapping.profileIri !== app.profile.iri || searchMapping.effectClass !== GC + 'External')
    throw new Error('PROFILE_NOT_APPROVED');
  const execution = await app.search(query.requestId, query.request, digest([searchMapping.digest, source]));
  const result = execution.result;
  if (result.executionIri !== query.executionIri) throw new Error('EXECUTION_MISMATCH');
  return {
    ...execution,
    bindings: result.status === 'succeeded' ? query.materialize(result) : [],
  };
}
