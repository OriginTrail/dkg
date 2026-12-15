import { isAbsoluteRfc3987IriV1, parseRdfLiteralLexicalTerm } from '@origintrail-official/dkg-rdf-utils';
import {
  formatSparqlTerm,
  unwrapIri,
  type SparqlTermContext,
  type SparqlTermKind,
  type SparqlTermPosition,
} from './sparql-terms.js';

/** An IRI accepted by the SPARQL grammar but unsafe for consistent RDF writes. */
export interface SparqlTermIriFailure {
  readonly kind: 'relative-iri' | 'rfc3987-iri';
  readonly termKind: SparqlTermKind;
  readonly position: SparqlTermPosition | 'datatype';
}

export interface InspectedWritableSparqlTerm {
  readonly rendered: string;
  readonly iriFailure: SparqlTermIriFailure | null;
}

/**
 * Validate the position's grammar and render the term, then classify the IRI
 * it names (including a literal's datatype). Grammar failures retain
 * formatSparqlTerm's error. A non-absolute or invalid RFC 3987 IRI is returned
 * separately so callers own enforcement, observation and error messages.
 */
export function inspectWritableSparqlTerm(
  term: string,
  context: SparqlTermContext,
): InspectedWritableSparqlTerm {
  const rendered = formatSparqlTerm(term, context);
  return { rendered, iriFailure: classifySparqlTermIri(term, context.position) };
}

// RFC 3986 §3.1: a letter, then letters, digits, `+`, `-` or `.`, then `:`.
const IRI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/**
 * Only the absolute-IRI rule, for callers that already validate grammar.
 * Relative IRIs are endpoint-dependent; other invalid RFC 3987 IRIs have
 * different acceptance across engines. Blank nodes and untyped literals
 * name no IRI. This function deliberately does not validate their syntax.
 */
export function classifySparqlTermIri(
  term: string,
  position: SparqlTermPosition,
): SparqlTermIriFailure | null {
  if (term.startsWith('_:')) return null;
  let iri: string;
  let iriPosition: SparqlTermIriFailure['position'] = position;
  let termKind: SparqlTermKind = 'iri';
  if (term.startsWith('"')) {
    const suffix = parseRdfLiteralLexicalTerm(term)?.suffix;
    if (suffix?.kind !== 'datatype') return null;
    iri = suffix.datatype;
    iriPosition = 'datatype';
    termKind = 'literal';
  } else {
    iri = unwrapIri(term);
  }
  if (isAbsoluteRfc3987IriV1(iri)) return null;
  return {
    kind: IRI_SCHEME.test(iri) ? 'rfc3987-iri' : 'relative-iri',
    position: iriPosition,
    termKind,
  };
}
