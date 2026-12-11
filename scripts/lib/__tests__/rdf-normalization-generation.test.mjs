import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('keeps both committed runtimes identical to their generator', () => {
    execFileSync(process.execPath, [fileURLToPath(new URL('../../../scripts/generate-rdf-normalization.mjs', import.meta.url)), '--check']);
  });

test('accepts Windows checkout newlines while still rejecting stale policy', () => {
    const root = mkdtempSync(join(tmpdir(), 'rdf-policy-'));
    const paths = ['packages/rdf-utils/scripts/generate-object-normalization.mjs',
      'packages/rdf-utils/src/object-normalization.generated.ts', 'packages/adapter-hermes/hermes-plugin/rdf_object_normalization.py',
      'packages/rdf-utils/scripts/object-normalization-policy.mjs', 'scripts/generate-rdf-normalization.mjs'];
    try {
      for (const path of paths) {
        const destination = join(root, path);
        mkdirSync(join(destination, '..'), { recursive: true });
        const source = new URL(`../../../${path}`, import.meta.url);
        writeFileSync(destination, readFileSync(source, 'utf8').replace(/\r?\n/g, '\r\n'));
      }
      const check = () => execFileSync(process.execPath, [join(root, paths[4]), '--check'], { stdio: 'pipe' });
      assert.doesNotThrow(check);
      const ts = readFileSync(join(root, paths[1]), 'utf8');
      writeFileSync(join(root, paths[1]), '// stale policy\r\n');
      assert.throws(check);
      writeFileSync(join(root, paths[1]), ts);
      writeFileSync(join(root, paths[2]), '# stale Python policy\r\n');
      assert.throws(check);
      rmSync(join(root, 'packages/adapter-hermes'), { recursive: true });
      assert.doesNotThrow(() => execFileSync(process.execPath, [join(root, paths[0]), '--check'], { stdio: 'pipe' }));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

