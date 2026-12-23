import { readFileSync } from 'node:fs';
import { literal, namedNode, Store, type Quad_Subject, type Term } from 'oxigraph';
import { NS, TYPE } from './rdf.js';
import { digest } from './search-index.js';

export const GC = 'urn:dkg:gc:';
const XSD = 'http://www.w3.org/2001/XMLSchema#';
export type Field = { path: string[]; codec: string; root: boolean; required: boolean; repeated: boolean };

// Only the operator's versioned file is loaded. Query text and marketplace
// descriptions never supply mappings, paths, defaults or permission grants.
export function namedMapping(source: string) {
  const store = new Store();
  store.load(source, { format: 'text/turtle' });
  const registrations = store.match(null, namedNode(TYPE), namedNode(GC + 'InvocationMapping'));
  if (registrations.length !== 1) throw new Error('AMBIGUOUS_REGISTRATION');
  const registration = registrations[0].subject;
  function one(subject: Quad_Subject, property: string, optional = false) {
    const terms = store.match(subject, namedNode(property), null);
    if (optional && !terms.length) return '';
    if (terms.length !== 1) throw new Error('INVALID_MAPPING_' + property);
    return terms[0].object.value;
  }
  const read = (key: string) => one(registration, GC + key);
  if (read('inputMode') !== GC + 'Named') throw new Error('NAMED_INPUTS_ONLY');
  const fields = new Map<string, Field>();
  const inputs = new Set<string>();
  for (const kind of ['input', 'result']) {
    for (const { object: field } of store.match(registration, namedNode(GC + kind), null)) {
      if (field.termType !== 'BlankNode' && field.termType !== 'NamedNode') throw new Error('INVALID_FIELD');
      const get = (key: string, optional = false) => one(field, GC + key, optional);
      const predicate = get('predicate'),
        path = get('path'),
        codec = get('codec');
      if (
        fields.has(predicate) ||
        predicate.startsWith(GC) ||
        !/^(?:\/[a-zA-Z0-9_]+)+$/.test(path) ||
        path.split('/').some((k) => ['__proto__', 'prototype', 'constructor'].includes(k)) ||
        ![GC + 'Iri', XSD + 'string', XSD + 'boolean', XSD + 'integer', XSD + 'double'].includes(codec)
      )
        throw new Error('INVALID_FIELD_MAPPING');
      if (kind === 'input') inputs.add(predicate);
      fields.set(predicate, {
        path: path.slice(1).split('/'),
        codec,
        root: kind === 'result' && get('scope') === GC + 'Root',
        required: get('required', true) === 'true',
        repeated: get('repeated', true) === 'true',
      });
    }
  }
  const template = read('template'),
    maxRows = Number(read('maxRows'));
  if (!Array.isArray(JSON.parse(template)) || !Number.isSafeInteger(maxRows) || maxRows < 1)
    throw new Error('INVALID_MAPPING_BOUNDS');
  return {
    graphId: read('graphId'),
    operation: read('operation'),
    effectClass: read('effectClass'),
    fields,
    inputs,
    template,
    maxRows,
    rows: read('rowsPath').slice(1).split('/'),
    profileIri: one(registration, NS + 'profile', true),
    digest: digest(source),
  };
}
export type Mapping = ReturnType<typeof namedMapping>;
export const searchMapping = namedMapping(readFileSync(new URL('./invocation.ttl', import.meta.url), 'utf8'));

export function decode(term: Term, codec: string) {
  if (codec === GC + 'Iri' && term.termType === 'NamedNode') return term.value;
  if (term.termType !== 'Literal' || term.datatype.value !== codec || term.language)
    throw new Error('INVALID_TERM_TYPE');
  if (codec === XSD + 'string') return term.value;
  if (codec === XSD + 'integer' && /^[+-]?\d+$/.test(term.value) && Number.isSafeInteger(Number(term.value)))
    return Number(term.value);
  throw new Error('UNSUPPORTED_INPUT');
}
export function at(value: unknown, path: string[]): unknown {
  for (const key of path) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) throw new Error('UNMAPPED_PATH');
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

export function encode(value: unknown, codec: string) {
  if (codec === GC + 'Iri' && typeof value === 'string' && /^[a-z][a-z0-9+.-]*:/i.test(value))
    return namedNode(value).toString();
  if (
    (codec === XSD + 'string' && typeof value === 'string') ||
    (codec === XSD + 'double' && typeof value === 'number' && Number.isFinite(value)) ||
    (codec === XSD + 'integer' && Number.isSafeInteger(value)) ||
    (codec === XSD + 'boolean' && typeof value === 'boolean')
  )
    return literal(String(value), namedNode(codec)).toString();
  throw new Error('INVALID_PROGRAM_OUTPUT');
}
