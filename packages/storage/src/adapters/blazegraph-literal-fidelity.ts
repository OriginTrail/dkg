// SPDX-License-Identifier: Apache-2.0
import { canonicalizeObjectTermForHash } from '@origintrail-official/dkg-core';
import { decodeRdfLiteralBody, parseRdfLiteralLexicalTerm } from '@origintrail-official/dkg-rdf-utils';
import type { Quad } from '../triple-store.js';

// Check the same decoded lexical value as the leaf computation. Do not
// change existing roots or let Blazegraph silently choose another day.
const typed = /^"([^"]*)"\^\^<http:\/\/www\.w3\.org\/2001\/XMLSchema#(gMonthDay|date|dateTime|integer|decimal)>$/;
export function checkBlazegraphObjects(...groups: ReadonlyArray<readonly Quad[]>): void {
  for (const quads of groups) for (const { object } of quads) {
    if (!object.startsWith('"') || !object.endsWith('>')) continue;
    const match = typed.exec(canonicalizeObjectTermForHash(object));
    if (!match) continue;
    const kind = match[2]!;
    // Calendar normalization can cross midnight. Validate the source date.
    const raw = kind === 'date' || kind === 'dateTime' ? parseRdfLiteralLexicalTerm(object) : null;
    const value = raw ? decodeRdfLiteralBody(raw.body) : match[1]!;
    if (value === null) continue;
    let reason: string | undefined;
    if (kind === 'gMonthDay' && /^--02-29(?:Z|[+-]\d\d:\d\d)?$/.test(value)) reason = 'February 29 is stored as March 1';
    if (kind === 'date' || kind === 'dateTime') {
      const calendar = kind === 'date'
        ? /^-?\d{4,}-\d\d-\d\d(?:Z|[+-]\d\d:\d\d)?$/
        : /^-?\d{4,}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?$/;
      if (!calendar.test(value)) continue;
      // Both the lexical date and the UTC date matter for BCE leap days.
      if (/^-?\d{10,}-|^-\d+-02-29/.test(value) || /^-\d+-02-29/.test(match[1]!)) reason = 'unsupported calendar date';
      if (/[+-]\d\d:[6-9]\d$/.test(value)) reason = 'invalid timezone minutes';
    }
    // The canonicalizer already removes padding in its numeric range.
    // Outside it, require the producer to supply an unpadded spelling.
    const numeric = kind === 'integer' ? /^[+-]?\d+$/.test(value)
      : kind === 'decimal' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value);
    if (numeric && /^(?:\+|-?0\d)/.test(value)) reason = 'remove the leading plus or redundant zeros';
    if (reason) throw new RangeError(`Blazegraph cannot preserve xsd:${kind}: ${reason}`);
  }
}
