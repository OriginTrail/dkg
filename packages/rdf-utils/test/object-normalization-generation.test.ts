import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { escapeRdfLiteral, isRdfTerm, normalizeRdfObject } from '../src/index.js';

describe('shared RDF normalization policy', () => {
  it('keeps both committed runtimes identical to their generator', () => {
    execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/generate-object-normalization.mjs', import.meta.url)), '--check']);
  });

  it('retains every ASCII control escape and already-formed term', () => {
    const short: Record<number, string> = { 8: '\\b', 9: '\\t', 10: '\\n', 12: '\\f', 13: '\\r' };
    for (const code of [...Array.from({ length: 32 }, (_, i) => i), 127]) {
      const expected = short[code] ?? `\\u${code.toString(16).toUpperCase().padStart(4, '0')}`;
      expect(escapeRdfLiteral(`a${String.fromCharCode(code)}z`)).toBe(`a${expected}z`);
    }
    for (const term of ['HTTP://x', 'HTTPS://x', 'urn:thing', 'DID:dkg:a', '_:blank', '"typed"@en']) {
      expect(isRdfTerm(term)).toBe(true);
      expect(normalizeRdfObject(term)).toBe(term);
    }
    expect(normalizeRdfObject('mailto:x')).toBe('"mailto:x"');
    expect(normalizeRdfObject('  🙂 café  ')).toBe('"  🙂 café  "');
  });
});
