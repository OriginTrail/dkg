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
 * Runs the script's own checks of the late member, step 6e and section 17. `logged`:
 * Node 2 missed the key; `direct`: Node 4 gets the first share at once; `again`: which
 * of the next shares arrives; `late`: Node 4 has the first share in the end.
 */
function lateMember({ logged = false, direct = false, again = 0, late = false }) {
  const source = script('devnet-test-sharing.sh');
  const parts = [/^N2_DRAFTS=[\s\S]*?^late_member_gets_share$/m, /^if ! \$N4_HAS_N2; then\n  N4_SYNC_LEFT_S=[\s\S]*?^fi$/m].map(pattern => source.match(pattern)?.[0]);
  assert.ok(parts.every(Boolean), 'execute the script\'s own checks');
  const { status, stdout, stderr } = spawnSync('bash', ['-c', `
    set -uo pipefail
    DEVNET_DIR=/nowhere; CG_ID=cg; N2_PORT=2; N4_PORT=4; N4_ADDR=0xAb; NAME='<name>'; SWM='{}'; N2_SHARED_AT=1000; N4_HAS_N2=false
    N2SECRET_QUERY='<urn:sharing:n2secret>'; SHARES=0; FIRST=${direct}
    WORK="$(mktemp -d)"; trap 'rm -r "$WORK"' EXIT; echo 1000 > "$WORK/now"
    date() { cat "$WORK/now"; }; pass() { echo $(( $(cat "$WORK/now") + $1 )) > "$WORK/now"; }
    ok() { echo "PASS $1"; }; fail() { echo "FAIL $1"; }; ql() { echo "$1"; }
    sharing_log_wait() { printf '%s\n' 'The owner of "cg" lists the new member 0xab, but' | grep -E "$3" && ${logged}; }
    wm_draft() { echo "DRAFT $4"; }; swm_share() { SHARES=$((SHARES + 1)); echo "SHARE $4 at $(date)"; }
    sharing_wait_for_count() { case "$4" in *n2again-*) ;; *) echo "WRONG $4" ;; esac; [ ${again} -gt 0 ] && [ "$SHARES" -ge ${again} ] || { pass "$2"; return 1; }; }
    sharing_expect_count() { echo "WAIT $6"; case "$8" in *n2secret*) $FIRST ;; *) false ;; esac && ok "$3" || { fail "$4"; return 1; }; }
    ${parts[0]}
    echo "drafts=$N2_DRAFTS"
    FIRST=${late}; pass 30
    ${parts[1]}
    exit 0
  `], { encoding: 'utf8' });
  assert.equal(status, 0, stderr);
  assert.doesNotMatch(stdout, /WRONG/);
  return stdout;
}

test('a late member must get the first share, unless the sharing node logged that it lacks the key', () => {
  const direct = lateMember({ direct: true });
  assert.match(direct, /had Node 4's key[\s\S]*PASS Node 4 sees Node 2's first share/);
  assert.doesNotMatch(direct, /SHARE|FAIL|by now/);
  assert.match(lateMember({ late: true }), /FAIL Node 4, approved after Node 2, has no data of Node 2's share[\s\S]*PASS Node 4 has Node 2's first share by now/);
});

test('without the key at the first share, the node shares again until a share arrives, for as long as its longest pause', () => {
  const second = lateMember({ logged: true, again: 2, late: true });
  assert.match(second, /did not have Node 4's key[\s\S]*SHARE n2-again-1 at 1000[\s\S]*SHARE n2-again-2 at 1020[\s\S]*PASS Node 4 sees a later share of Node 2 \(2 made, 20s after the first\)/);
  assert.match(second, /drafts=n2-private-draft n2-again-1 n2-again-2\n/);
  assert.doesNotMatch(second, /FAIL|n2-again-3/);
  // The longest pause of a healthy owner is 2 minutes.
  assert.doesNotMatch(lateMember({ logged: true, again: 8, late: true }), /FAIL/);
  assert.match(lateMember({ logged: true, late: true }), /at 1220\n[\s\S]*FAIL Node 4, approved after Node 2, has none of the 12 shares Node 2 made in the 240s after its first/);
});

test('a first share that missed the late member must still arrive with a sync, within 16 minutes of the share', () => {
  assert.match(lateMember({ logged: true, again: 1, late: true }), /WAIT 930\nPASS Node 4 has Node 2's first share by now/);
  assert.match(lateMember({ logged: true, again: 1 }), /PASS Node 4 sees a later share[\s\S]*FAIL Node 4 never got Node 2's first share/);
});
