import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { escapeRdfLiteral, isRdfTerm, normalizeRdfObject } from '../src/index.js';

describe('shared RDF normalization policy', () => {
  it('keeps both committed runtimes identical to their generator', () => {
    execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/generate-object-normalization.mjs', import.meta.url)), '--check']);
  });

  it('accepts Windows checkout newlines while still rejecting stale policy', () => {
    const root = mkdtempSync(join(tmpdir(), 'rdf-policy-'));
    const paths = ['rdf-utils/scripts/generate-object-normalization.mjs',
      'rdf-utils/src/object-normalization.generated.ts', 'adapter-hermes/hermes-plugin/rdf_object_normalization.py'];
    try {
      for (const path of paths) {
        const destination = join(root, path);
        mkdirSync(join(destination, '..'), { recursive: true });
        const source = new URL(`../../${path}`, import.meta.url);
        writeFileSync(destination, readFileSync(source, 'utf8').replace(/\r?\n/g, '\r\n'));
      }
      const check = () => execFileSync(process.execPath, [join(root, paths[0]), '--check'], { stdio: 'pipe' });
      expect(check).not.toThrow();
      const ts = readFileSync(join(root, paths[1]), 'utf8');
      writeFileSync(join(root, paths[1]), '// stale policy\r\n');
      expect(check).toThrow();
      writeFileSync(join(root, paths[1]), ts);
      writeFileSync(join(root, paths[2]), '# stale Python policy\r\n');
      expect(check).toThrow();
      rmSync(join(root, 'adapter-hermes'), { recursive: true });
      expect(() => execFileSync(process.execPath, [join(root, paths[0]), '--check', '--typescript-only'], { stdio: 'pipe' })).not.toThrow();
    } finally { rmSync(root, { recursive: true, force: true }); }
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
