// SPDX-License-Identifier: Apache-2.0
import { canonicalizeObjectTermForHash } from '@origintrail-official/dkg-core';
import type { Quad } from '../triple-store.js';

// Check the same decoded lexical value as the leaf computation. Do not
// change existing roots or let Blazegraph silently choose another day.
const typed = /^"([^"]*)"\^\^<http:\/\/www\.w3\.org\/2001\/XMLSchema#(gMonthDay|date|dateTime|integer|decimal)>$/;
export function checkBlazegraphObjects(...groups: ReadonlyArray<readonly Quad[]>): void {
  for (const quads of groups) for (const { object } of quads) {
    if (!object.startsWith('"') || !object.endsWith('>')) continue;
    const match = typed.exec(canonicalizeObjectTermForHash(object));
    if (!match) continue;
    const value = match[1]!, kind = match[2]!;
    let reason: string | undefined;
    if (kind === 'gMonthDay' && value.startsWith('--02-29')) reason = 'February 29 is stored as March 1';
    if (kind === 'date' || kind === 'dateTime') {
      if (/^-?\d{10,}-|^-\d+-02-29/.test(value)) reason = 'unsupported calendar date';
      if (/[+-]\d\d:[6-9]\d$/.test(value)) reason = 'invalid timezone minutes';
    }
    // The canonicalizer already removes padding in its numeric range.
    // Outside it, require the producer to supply an unpadded spelling.
    if ((kind === 'integer' || kind === 'decimal') && /^(?:\+|-?0\d)/.test(value)) reason = 'remove the leading plus or redundant zeros';
    if (reason) throw new RangeError(`Blazegraph cannot preserve xsd:${kind}: ${reason}`);
  }
}
