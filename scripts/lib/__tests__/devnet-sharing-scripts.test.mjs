import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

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

test('the sealed-share script takes no refused read for an empty shared memory', () => {
  const reads = script('devnet-test-seal-decouple.sh').match(/^swm_has\(\) \{[\s\S]*?^\}/m)?.[0];
  assert.ok(reads, 'execute the script\'s own read');
  const read = (...answers) => {
    const { stdout, stderr } = spawnSync('bash', ['-c', `
      api() { echo "$2 $3" >&2; echo . >> "$ASKED"; case "$(grep -c . "$ASKED")" in
        ${answers.map((answer, i) => `${i === answers.length - 1 ? '*' : i + 1}) echo '${answer}' ;;`).join('\n')}
      esac; }
      code_of() { echo "\${1%% *}"; }; body_of() { echo "\${1#* }"; }; log() { echo "$*"; }; sleep() { SECONDS=$((SECONDS + 20)); }
      ASKED=$(mktemp); NODE=1; CG=cg
      ${reads}
      swm_has urn:x; rm "$ASKED"
    `], { encoding: 'utf8' });
    return { stdout, asked: stderr.match(/^POST \/api\/query\/bounded$/gm)?.length, stderr };
  };
  const rows = count => `200 {"result":{"type":"bindings","bindings":[${Array(count).fill('{"o":"v"}').join(',')}]}}`;
  assert.deepEqual([read(rows(1)).stdout, read(rows(0)).stdout], ['true', 'false']);
  const later = read('403 {"code":"QUERY_ACCESS_DENIED"}', '503 {"retryable":true}', rows(1));
  assert.deepEqual([later.stdout, later.asked], ['true', 3]);
  const never = read('403 {"code":"QUERY_ACCESS_DENIED"}');
  assert.deepEqual([never.stdout, never.asked], ['', 7]);
  assert.match(never.stderr, /shared memory of cg can't be read \(HTTP 403\): .*QUERY_ACCESS_DENIED/);
  const broken = read('500 {"error":"x"}');
  assert.deepEqual([broken.stdout, broken.asked], ['', 1]);
});

const NOT_YET = [503, '{"error":"still loading","code":"CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE","retryable":true}'];
const holds = (...values) => [200, JSON.stringify({ result: { bindings: values.map(value => ({ v: `"${value}"` })) } })];

/** Runs `call` with the recovery script's own reads; the node answers `replies` in turn (the last one repeats), and time passes only in `sleep`. */
function recoveryReads(call, ...replies) {
  const source = script('devnet-test-swm-recovery.sh');
  const parts = [/^fail\(\).*$/m, /^log\(\).*$/m, /^(?:ARRIVAL_LIMIT_S|SETTLED_READS|NOT_YET_LIMIT_S|SCHEMA_NAME|V1|V2)=.*$/gm,
    /^VALUES=''\nread_values\(\) \{[\s\S]*?^\}/m, /^arrives\(\) \{[\s\S]*?^\}/m, /^stays\(\) \{[\s\S]*?^\}/m].map(pattern => source.match(pattern));
  assert.ok(parts.every(Boolean), 'execute the script\'s own reads');
  const cases = replies.map(([status, body], i) => `${i === replies.length - 1 ? '*' : i + 1}) printf '%s\\n' ${status} '${body}' ;;`).join('\n');
  const { status, stdout, stderr } = spawnSync('bash', ['-c', `
    set -uo pipefail
    DEVNET_DIR=/nowhere; API_PORT_BASE=1; ROOT=urn:x
    . "$LIB"
    WORK="$(mktemp -d)"; trap 'rm -r "$WORK"' EXIT; echo 1000 > "$WORK/now"
    date() { cat "$WORK/now"; }; sleep() { echo $(( $(cat "$WORK/now") + $1 )) > "$WORK/now"; }
    api() { echo . >> "$WORK/asked"; case "$(grep -c . "$WORK/asked")" in
      ${cases}
    esac; }
    ${parts.map(part => (part.index === undefined ? part.join('\n') : part[0])).join('\n')}
    ${call}
  `], { encoding: 'utf8', env: { ...process.env, LIB: fileURLToPath(new URL('../../devnet-lib.sh', import.meta.url)) } });
  return { status, stdout, stderr };
}
const ARRIVES = 'arrives 2 cg "$V1" "$V2" test';
const STAYS = 'stays 2 cg "$V1" 8 test';

test('a member may show the old value until it shows the new one, whether or not anybody saw the old one', () => {
  for (const replies of [[NOT_YET, holds('v1'), holds('v1'), holds('v2')], [NOT_YET, holds('v2')]]) {
    const settled = recoveryReads(ARRIVES, ...replies);
    assert.equal(settled.status, 0, settled.stderr);
    assert.match(settled.stdout, new RegExp(`shows \\["v2"\\] \\(after ${replies.length - 2} reads`));
  }
});

test('both values, neither, the old one again, or only the old one fails', () => {
  for (const [replies, message] of [
    [[holds('v1'), holds('v2', 'v1')], /shows \["v1","v2"\], expected exactly/],
    [[holds('v1'), holds()], /shows \[\], expected exactly/],
    [[holds('v2'), holds('v1')], /showed \["v2"\] and then \["v1"\] again/],
    [[holds('v1')], /did not settle on \["v2"\] within 180 s, read last: \["v1"\]/],
    [[NOT_YET], /read last: only "not yet"/],
    [[[500, '{"retryable":true}']], /did not answer the read/],
    [[[503, '{"error":"busy"}']], /did not answer the read/],
    [[[200, '{}']], /without a result/],
  ]) {
    const { status, stderr } = recoveryReads(ARRIVES, ...replies);
    assert.equal(status, 1, String(message));
    assert.match(stderr, message);
  }
});

test('a value that has to stay is read for the whole time, and one other answer fails', () => {
  const stayed = recoveryReads(STAYS, NOT_YET, holds('v1'));
  assert.equal(stayed.status, 0, stayed.stderr);
  assert.match(stayed.stdout, /\(8 reads\)/);
  assert.match(recoveryReads(STAYS, holds('v1'), holds('v1'), holds('v1'), holds('v1'), holds('v1'), holds('v1'), holds('v2')).stderr, /shows \["v2"\], expected exactly \["v1"\]/);
  assert.match(recoveryReads(STAYS, NOT_YET).stderr, /answered only 0 reads in 128 s/);
});

test('the recovery script puts every node back, also after one that fails, and keeps that one for the exit', t => {
  const source = script('devnet-test-swm-recovery.sh');
  const parts = [/^back_to_usual\(\) \{[\s\S]*?^\}/m, /^catalog_off\(\) \{[\s\S]*?^\}/m].map(pattern => source.match(pattern)?.[0]);
  assert.ok(parts.every(Boolean), 'execute the script\'s own clean-up');
  const home = mkdtempSync(join(tmpdir(), 'dkg-back-to-usual-'));
  t.after(() => rmSync(home, { recursive: true }));
  const usual = '{"rfc64Catalog":{"rollout":{"defaultMode":"catalog"}}}';
  for (const node of ['node5', 'node6']) { mkdirSync(join(home, node)); writeFileSync(join(home, node, 'config.json'), usual); }
  const { status, stdout, stderr } = spawnSync('bash', ['-c', `
    set -uo pipefail
    DEVNET_HOME="$1"; SCRIPT_DIR=/nonexistent; TOUCHED=' 5 6'; ABSENT=5
    rejoin_node() { echo "rejoin $1"; [ "$1" != "$ABSENT" ]; }
    ${parts.join('\n')}
    catalog_off 6 && grep killSwitch "$DEVNET_HOME/node6/config.json"
    back_to_usual; echo "status $? left$TOUCHED"
    ABSENT=none; back_to_usual; echo "status $? left$TOUCHED"
  `, 'bash', home], { encoding: 'utf8' });
  assert.equal(status, 0, stderr);
  assert.match(stdout, /"killSwitch": true\nrejoin 5\nrejoin 6\nstatus 1 left 5\nrejoin 5\nstatus 0 left\n$/);
  assert.equal(readFileSync(join(home, 'node6/config.json'), 'utf8'), usual);
});

/**
 * Runs the script's own checks of the late member, step 6e and section 17. `arrives`:
 * a pattern of the numbers of Node 2's shares that reach Node 4 within the wait,
 * 0 for the first; `late`: Node 4 has the first share in the end.
 */
function lateMember(arrives, late = true) {
  const source = script('devnet-test-sharing.sh');
  const parts = [/^N2_DRAFTS=[\s\S]*?^late_member_gets_share$/m, /^if ! \$N4_HAS_N2; then\n  N4_SYNC_LEFT_S=[\s\S]*?^fi$/m].map(pattern => source.match(pattern)?.[0]);
  assert.ok(parts.every(Boolean), 'execute the script\'s own checks');
  const { status, stdout, stderr } = spawnSync('bash', ['-c', `
    set -uo pipefail
    CG_ID=cg; N2_PORT=2; N4_PORT=4; NAME='<name>'; SWM='{}'; N2_SHARED_AT=1000; N4_HAS_N2=false
    N2SECRET_QUERY='<urn:sharing:n2secret>'; LAST=0; SHARING_WAIT_POLLS=1
    WORK="$(mktemp -d)"; trap 'rm -r "$WORK"' EXIT; echo 1000 > "$WORK/now"
    date() { cat "$WORK/now"; }; pass() { echo $(( $(cat "$WORK/now") + $1 )) > "$WORK/now"; }
    ok() { echo "PASS $1"; }; fail() { echo "FAIL $1"; }; ql() { echo "$1"; }
    wm_draft() { echo "DRAFT $4 $5"; }; swm_share() { LAST=\${4##*-}; echo "SHARE $4 at $(date)"; }
    sharing_wait_for_count() {
      case "$LAST:$4" in "0:$N2SECRET_QUERY"|"$LAST:SELECT ?name WHERE { <urn:sharing:n2again-$LAST> $NAME ?name }") ;; *) echo "WRONG $LAST $4" ;; esac
      pass "$2"; case "$LAST" in ${arrives}) return 0 ;; esac; return 1
    }
    sharing_expect_count() { echo "WAIT $6"; [ "$8" = "$N2SECRET_QUERY" ] && ${late} && ok "$3" || { fail "$4"; return 1; }; }
    ${parts[0]}
    echo "drafts=$N2_DRAFTS"
    pass 30
    ${parts[1]}
    exit 0
  `], { encoding: 'utf8' });
  assert.equal(status, 0, stderr);
  assert.doesNotMatch(stdout, /WRONG/);
  return stdout;
}

test('a late member must get two shares in a row, the first one and one more', () => {
  const direct = lateMember('*');
  assert.match(direct, /SHARE n2-again-1 at 1020\n[\s\S]*PASS Node 4, approved after Node 2, gets Node 2's shares: two in a row \(2 made, 40s after the first\)\ndrafts=n2-private-draft n2-again-1\n/);
  assert.doesNotMatch(direct, /FAIL|n2-again-2|by now/);
});

test('while the first shares miss the late member, the node shares again for as long as its longest pause', () => {
  // The first request ran into its limit: the next one comes 2 minutes later.
  const later = lateMember('7|8');
  assert.match(later, /SHARE n2-again-7 at 1140[\s\S]*PASS Node 4, approved after Node 2, gets Node 2's shares: two in a row \(9 made, 180s after the first\)/);
  assert.doesNotMatch(later, /FAIL/);
  // The last one within the limit still gets the share that confirms it.
  assert.match(lateMember('11|12'), /SHARE n2-again-12 at 1240\n[\s\S]*two in a row/);
  assert.match(lateMember('none'), /SHARE n2-again-11 at 1220\n[\s\S]*FAIL Node 4, approved after Node 2, never got two shares of Node 2 in a row/);
});

test('one share that a sync brought does not count', () => {
  for (const arrives of ['0', '4', '2|6']) assert.match(lateMember(arrives), /FAIL Node 4, approved after Node 2, never got two shares of Node 2 in a row/, arrives);
});

test('a first share that missed the late member must still arrive with a sync, within 16 minutes of the share', () => {
  assert.match(lateMember('1|2'), /WAIT 870\nPASS Node 4 has Node 2's first share by now/);
  assert.match(lateMember('1|2', false), /two in a row[\s\S]*FAIL Node 4 never got Node 2's first share/);
});

test('the invite test reads the historical triple again after an empty answer only, and at most 15 times', t => {
  const source = script('devnet-test-invite-flow.sh');
  const parts = [/^ok\(\).*$/m, /^fail\(\).*$/m, /^note\(\).*$/m,
    /^for attempt in \$\(seq 1 15\); do\n  pre_member_query=[\s\S]*?^ok "N2 holds the exact historical SWM triple from catch-up"$/m]
    .map(pattern => source.match(pattern)?.[0]);
  assert.ok(parts.every(Boolean), 'execute the script\'s own read');
  const home = mkdtempSync(join(tmpdir(), 'dkg-invite-read-'));
  t.after(() => rmSync(home, { recursive: true }));
  const log = join(home, 'asked');
  /** Runs the read against a node that answers `replies` in turn (the last one repeats), without waiting. */
  const read = (...replies) => {
    writeFileSync(log, '');
    const cases = replies.map((reply, i) => `${i === replies.length - 1 ? '*' : i + 1}) printf '%s\\n' '${reply}' ;;`).join('\n');
    const { status, stdout, stderr } = spawnSync('bash', ['-c', `
      set -uo pipefail
      N2=n2; pre_query_body='{}'
      api() { echo "$1 $2 $3" >> "$ASKED"; case "$(grep -c . "$ASKED")" in
        ${cases}
      esac; }
      sleep() { :; }
      ${parts.join('\n')}
    `], { encoding: 'utf8', env: { ...process.env, ASKED: log } });
    return { status, stdout, stderr, asked: readFileSync(log, 'utf8').match(/^n2 POST \/api\/query$/gm)?.length };
  };
  const answer = (...values) => JSON.stringify({ result: { bindings: values.map(value => ({ o: `"${value}"` })) } });
  const right = answer('Before approval');

  for (const [replies, asked] of [[[right], 1], [[answer(), right], 2]]) {
    const passed = read(...replies);
    assert.deepEqual([passed.status, passed.asked], [0, asked], passed.stderr);
    assert.match(passed.stdout, /N2 holds the exact historical SWM triple/);
  }
  for (const wrong of [answer('After approval'), answer('Before approval', 'After approval'), '{"error":"busy"}', 'not JSON']) {
    const failed = read(wrong, right);
    assert.deepEqual([failed.status, failed.asked], [1, 1], wrong);
    assert.match(failed.stdout, /N2 missed historical SWM data/);
  }
  const never = read(answer());
  assert.deepEqual([never.status, never.asked], [1, 15], never.stderr);
  assert.match(never.stdout, /N2 missed historical SWM data/);
});
