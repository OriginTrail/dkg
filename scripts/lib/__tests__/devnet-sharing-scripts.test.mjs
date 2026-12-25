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

const UNAVAILABLE = '{"error":"still loading","code":"CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE","retryable":true}';

/** The recovery script's read after a restart; the node answers `replies` in turn (the last one repeats). */
function readAfterRestart(...replies) {
  const source = script('devnet-test-swm-recovery.sh');
  const helpers = [
    /^api_call\(\) \{[\s\S]*?^\}/m, /^parse_json\(\).*$/m, /^api_read_retrying\(\) \{[\s\S]*?^\}/m,
  ].map(pattern => source.match(pattern)?.[0]);
  const fail = source.match(/^fail\(\).*$/m)?.[0];
  assert.ok(helpers.every(Boolean) && fail, 'execute the script\'s own read and retry');
  const cases = replies.map(([status, body], i) =>
    `${i === replies.length - 1 ? '*' : i + 1}) printf '%s' '${body}' > "$out"; printf ${status};;`).join('\n');
  return spawnSync('bash', ['-c', `
    set -euo pipefail
    TMPDIR="$(mktemp -d)"; trap 'rm -rf "$TMPDIR"' EXIT
    node_port() { echo 1; }; node_token() { echo t; }
    curl() {
      local out; while [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done
      echo . >> "$TMPDIR/asked"
      case "$(grep -c . "$TMPDIR/asked")" in
      ${cases}
      esac
    }
    sleep() { echo "slept $1" >&2; }
    ${fail}
    ${source.match(/^READ_RETRY_LIMIT_SECS=.*$/m)[0]}
    ${helpers.join('\n')}
    api_read_retrying 2 POST /api/query '{}'
  `], { encoding: 'utf8' });
}

test('a read right after a restart is asked again while the node says not yet, for a minute', () => {
  const answered = readAfterRestart([503, UNAVAILABLE], [503, UNAVAILABLE], [200, '{"result":{"bindings":[]}}']);
  assert.equal(answered.status, 0, answered.stderr);
  assert.equal(answered.stdout, '{"result":{"bindings":[]}}\n');
  assert.equal(answered.stderr.match(/^slept 3$/gm).length, 2);

  const never = readAfterRestart([503, UNAVAILABLE]);
  assert.equal(never.status, 1);
  assert.match(never.stderr, /FAIL: node 2 still answers 503 CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE after 60 s/);
  assert.equal(never.stderr.match(/^slept 3$/gm).length, 20);

  for (const reply of [[503, '{"error":"busy"}'], [500, '{"retryable":true}']]) {
    const once = readAfterRestart(reply);
    assert.equal(once.status, 1);
    assert.match(once.stderr, /FAIL: node 2 did not answer the read/);
    assert.doesNotMatch(once.stderr, /slept/);
  }

  const reads = script('devnet-test-swm-recovery.sh').match(/^(MEMBER_BEFORE|AFTER)="\$\(swm_values .*$/gm);
  assert.deepEqual(reads?.map(line => line.includes('api_read_retrying')), [true, true]);
});
