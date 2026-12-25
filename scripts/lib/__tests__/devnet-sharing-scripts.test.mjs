import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const script = name => readFileSync(new URL(`../../${name}`, import.meta.url), 'utf8');

test('the sealed-share script takes the 201 of a create for success, and nothing else', () => {
  const source = script('devnet-test-seal-decouple.sh');
  const helpers = source.match(/^# req_ok [\s\S]*?(?=^# preflight)/m)?.[0];
  const create = source.match(/^req_\w+ "B-setup create".*$/m)?.[0];
  assert.ok(helpers && create, 'execute the script\'s own check of the create');
  const check = status => spawnSync('bash', ['-c', `
    api() { echo ${status}; }; code_of() { echo "$1"; }; body_of() { echo body; }; bad() { echo "BAD $*"; }
    NODE=1; CG=cg; NAME_B=b
    ${helpers}
    ${create}
  `], { encoding: 'utf8' }).stdout.trim();
  assert.equal(check(201), '');
  assert.equal(check(200), 'BAD B-setup create failed (HTTP 200): body');
  assert.equal(check(409), 'BAD B-setup create failed (HTTP 409): body');
});
