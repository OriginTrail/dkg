import type { Quad } from '@origintrail-official/dkg-storage';
import {
  canonicalizeRdfObjectTerm, decodeNTriplesIriEscapesStrict, escapeRdfLiteral, parseRdfLiteralTerm,
} from '@origintrail-official/dkg-rdf-utils';

type PublicQuad = Pick<Quad, 'subject' | 'predicate' | 'object'>;

/** A character that the stores write in different ways inside a literal, or an escape that only one of them uses. */
const WRITTEN_DIFFERENTLY = /[^\x20-\x7e]|(?<!\\)(?:\\\\)*\\[^"\\nrt]/;

const dependsOnTheStore = ({ object }: PublicQuad): boolean => object.startsWith('"') && WRITTEN_DIFFERENTLY.test(object);

/**
 * Whether stores give these rows back in different texts: `"café"` from one is
 * `"caf\u00E9"` from Blazegraph. IRIs have one form, the reader decodes them.
 */
export const textDependsOnTheStore = (quads: readonly PublicQuad[]): boolean => quads.some(dependsOnTheStore);

/**
 * The same rows in the other texts that a store gives for them: with their
 * letters, and in ASCII as Blazegraph writes them. Made one at a time, as each
 * takes a pass over all rows, and none for rows that every store writes alike.
 */
export function* otherTextForms<Row extends PublicQuad>(quads: readonly Row[]): Generator<readonly Row[]> {
  if (!textDependsOnTheStore(quads)) return;
  for (const write of [canonicalizeRdfObjectTerm, asBlazegraphWrites]) {
    let differs = false;
    const rows = quads.map((quad) => {
      if (!dependsOnTheStore(quad)) return quad;
      const object = write(quad.object);
      if (object === quad.object) return quad;
      differs = true;
      return { ...quad, object };
    });
    if (differs) yield rows;
  }
}

/**
 * Rows as they came from another node, for the store to write. Blazegraph names
 * an emoji by two escapes, which the other stores refuse, so such texts are
 * written with their letters. The terms stay the same, also their datatypes.
 */
export const rowsForEveryStore = <Row extends PublicQuad>(quads: readonly Row[]): Row[] => quads.map((quad) =>
  (dependsOnTheStore(quad) ? { ...quad, object: rewritten(quad.object, escapeRdfLiteral, (iri) => iri) } : quad));

/** The literals that are not valid, such as half an emoji: one store takes what another one refuses. */
export const literalsNotEveryStoreTakes = (quads: readonly PublicQuad[]): string[] => quads.filter(dependsOnTheStore)
  .map(({ object }) => object).filter((object) => parseRdfLiteralTerm(object, { combineSurrogatePairs: true }) === null);

/** The literal as Blazegraph answers a CONSTRUCT. */
const asBlazegraphWrites = (object: string): string => rewritten(object, inAscii, inAscii);

/** The literal with its value and the IRI of its datatype written anew. One that is not valid stays as it is. */
function rewritten(object: string, writeValue: (value: string) => string, writeIri: (iri: string) => string): string {
  const literal = parseRdfLiteralTerm(object, { combineSurrogatePairs: true });
  if (!literal) return object;
  const text = `"${writeValue(literal.value)}"`;
  if (literal.kind === 'language') return `${text}@${literal.language}`;
  if (literal.kind !== 'typed') return text;
  const datatype = decodeNTriplesIriEscapesStrict(literal.datatype);
  return datatype === null ? object : `${text}^^<${writeIri(datatype)}>`;
}

const SHORT: Readonly<Record<string, string>> = { '\\': '\\\\', '"': '\\"', '\n': '\\n', '\r': '\\r', '\t': '\\t' };

/** Without the `u` flag, so a character outside the basic plane, such as an emoji, gives two escapes. */
const inAscii = (value: string): string => value.replace(/[^\x20-\x7e]|["\\]/g, (character) =>
  SHORT[character] ?? `\\u${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`);
