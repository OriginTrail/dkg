import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from 'yaml';

const runner = readFileSync(new URL('../../devnet-test-edge-update.sh', import.meta.url), 'utf8');
const config = parse(runner.split('cat > "$VERDACCIO_CONFIG" <<EOF\n')[1].split('\nEOF')[0]);

test('a cold edge update fetches third-party dependencies but never substitutes a public DKG release', () => {
  assert.deepEqual(Object.keys(config.packages), ['@origintrail-official/*', '**']);
  assert.equal(config.packages['@origintrail-official/*'].proxy, undefined);
  const uplink = config.packages['**'].proxy;
  assert.equal(config.uplinks[uplink].url, 'https://registry.npmjs.org/');
  assert.match(config.packages['**'].publish, /\$authenticated$/);
});

test('the local registry listens on the same IPv4 loopback as the readiness probe', () => {
  assert.ok(runner.includes('--listen "127.0.0.1:$VERDACCIO_PORT"'));
  assert.ok(runner.includes('http://127.0.0.1:$VERDACCIO_PORT/-/ping'));
});
