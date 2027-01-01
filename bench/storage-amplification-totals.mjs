// SPDX-License-Identifier: Apache-2.0
import { quadToNQuad } from '../packages/storage/dist/bounded-rdf.js';

export class LogicalTotals {
  terms = new Set();
  logicalBytes = 0;
  logicalTriples = 0;

  add(quads) {
    for (const quad of quads) {
      this.terms.add(quad.subject);
      this.terms.add(quad.predicate);
      this.terms.add(quad.object);
      this.terms.add(quad.graph);
      this.logicalBytes += Buffer.byteLength(quadToNQuad(quad)) + 1;
    }
    this.logicalTriples += quads.length;
  }
}
