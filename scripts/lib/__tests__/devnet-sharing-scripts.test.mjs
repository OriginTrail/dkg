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

  const source = script('devnet-test-swm-recovery.sh');
  const start = source.indexOf('" start-node "$MEMBER_NODE"');
  assert.ok(start > 0);
  const reads = source.slice(start).match(/\$\(swm_values .*$/gm);
  assert.deepEqual(reads?.map(line => line.includes('api_read_retrying')), [true]);
  assert.match(source, /^wait_for_replacement\(\) \{[^}]*swm_values "\$node" api_read_retrying/m);
});

/** Run functions of the recovery script by name, with `setup` before them and `call` after. */
function runRecoveryFunctions(names, setup, call) {
  const source = script('devnet-test-swm-recovery.sh');
  const parts = names.map(name => source.match(new RegExp(`^${name}\\(\\) (?:\\{[\\s\\S]*?^\\}|.*\\}$)`, 'm'))?.[0]);
  assert.ok(parts.every(Boolean), `the script has ${names.join(', ')}`);
  return spawnSync('bash', ['-c', `
    set -euo pipefail
    WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
    ${source.match(/^CATCH_UP_LIMIT_SECS=.*$/m)[0]}
    ${setup}
    ${parts.join('\n')}
    ${call}
  `], { encoding: 'utf8' });
}

test('a restarted member must reach the new value alone, and never holds both', () => {
  // The member answers `values` in turn; the last one repeats.
  const reach = (...values) => runRecoveryFunctions(['log', 'fail', 'wait_for_replacement'], `
    sleep() { echo "slept $1" >&2; }
    swm_values() {
      echo . >> "$WORK/asked"
      case "$(grep -c . "$WORK/asked")" in
      ${values.map((value, i) => `${i === values.length - 1 ? '*' : i + 1}) echo '${value}';;`).join('\n')}
      esac
    }`, 'wait_for_replacement 2');

  const replaced = reach('["v1"]', '["v1"]', '["v2"]');
  assert.equal(replaced.status, 0, replaced.stderr);
  assert.match(replaced.stdout, /after 0 s of reads: \["v1"\]\n.*after 2 s of reads: \["v2"\]\n$/);
  assert.equal(reach('["v2"]').status, 0);

  const both = reach('["v1"]', '["v1","v2"]', '["v2"]');
  assert.equal(both.status, 1);
  assert.match(both.stderr, /FAIL: expected \["v2"\] in place of \["v1"\], got \["v1","v2"\]/);

  const stale = reach('["v1"]');
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /FAIL: the member still answers \["v1"\] 120 s after its first answer/);
  assert.equal(stale.stderr.match(/^slept 1$/gm).length, 120);
});

test('the recovery script names the nodes that sent the member their catalog heads after its restart', () => {
  const line = (time, peer) => `2026-01-02 ${time} connect 0dd3 [DKGAgent] Replayed 1 RFC-64 catalog head(s) to ${peer}`;
  const found = runRecoveryFunctions(['catalog_replays_to'], `
    DEVNET_DIR="$WORK"; mkdir "$WORK/node1" "$WORK/node2" "$WORK/node3"
    printf '%s\\n' '${line('10:00:00', 'EGi6Me7h')}' '${line('10:00:05', 'xxrbnojR')}' '${line('10:00:09', 'EGi6Me7h')}' > "$WORK/node1/daemon.log"
    echo 'nothing here' > "$WORK/node2/daemon.log"
  `, 'catalog_replays_to 12D3KooWEGi6Me7h "2026-01-02 10:00:01"');
  assert.equal(found.status, 0, found.stderr);
  assert.equal(found.stdout, `node1: ${line('10:00:09', 'EGi6Me7h')}\n`);
});
