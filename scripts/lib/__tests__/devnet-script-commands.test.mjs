import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';

const SCRIPTS = new URL('../../', import.meta.url);
const shellScripts = readdirSync(SCRIPTS).filter(name => name.endsWith('.sh'));

/** Lines of every script that match, comments left out. */
function codeLines(pattern) {
  return shellScripts.flatMap(name => readFileSync(new URL(name, SCRIPTS), 'utf8').split('\n')
    .map((line, index) => ({ at: `scripts/${name}:${index + 1}`, line }))
    .filter(({ line }) => !line.trim().startsWith('#') && pattern.test(line)));
}

// `devnet.sh stop` ignores a node number and stops the whole network.
test('no script asks `devnet.sh stop` for one node', () => {
  const calls = codeLines(/devnet\.sh"?\s+stop[ \t]+"?(\$\{?[A-Za-z_0-9]|[0-9]+(?![0-9>]))/);
  assert.deepEqual(calls.map(({ at, line }) => `${at}: ${line.trim()}`), [], 'use `devnet.sh stop-node <N>`');
});
