import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
const helper = fileURLToPath(new URL('../devnet-ka-publish.mjs', import.meta.url));
const run = (command, value, env = {}, args = []) => spawnSync(process.execPath, [helper, command, ...args], {
  input: value === undefined ? undefined : JSON.stringify(value), encoding: 'utf8', env: { ...process.env, ...env },
});
const ok = result => { assert.equal(result.status, 0, result.stderr); return result.stdout; };
const temporary = fn => { const dir = mkdtempSync(join(tmpdir(), 'dkg-ka-plan-')); try { fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); } };
const publishPlan = (assets, clearAfter = 'true', extra = '') => {
  const [metadata, ...requests] = ok(run('plan-publish', assets, {}, ['cg', clearAfter, extra])).trimEnd().split('\n');
  const [count, roots, names] = metadata.split('\t');
  return { count: Number(count), roots: JSON.parse(roots), names: JSON.parse(names),
    requests: requests.map(record => { const [endpoint, body] = record.split('\t'); return { endpoint, body: JSON.parse(body) }; }) };
};
const readCreatePlan = file => {
  const [metadata, ...records] = readFileSync(file, 'utf8').trimEnd().split('\n');
  return [JSON.parse(metadata), ...records.map(record => {
    const [body, shareEndpoint, shareBody, pending] = record.split('\t');
    return { body: JSON.parse(body), shareEndpoint, shareBody: JSON.parse(shareBody), ...JSON.parse(pending) };
  })];
};
const q = subject => ({ subject, predicate: 'urn:p', object: '"value"' });

test('plans ordered per-root assets, keeps generated children with their root and preserves subgraphs', () => temporary(dir => {
  const file = join(dir, 'plan');
  ok(run('plan-create', { contextGraphId: 'cg', subGraphName: 'part', quads: [q('urn:a'), q('urn:a/.well-known/genid/1'), q('urn:b')] },
    { PLAN_FILE: file, NAME_PREFIX: 'Demo', NONCE: 'stable', EXTRA_FIELDS: '' }));
  const [meta, a, b] = readCreatePlan(file);
  assert.deepEqual(meta, { contextGraphId: 'cg', totalQuads: 3, count: 2 });
  assert.equal(a.name, 'demo-stable-1-urn-a'); assert.equal(b.name, 'demo-stable-2-urn-b');
  assert.equal(a.body.quads.length, 2); assert.equal(b.body.quads.length, 1);
  assert.equal(a.body.subGraphName, 'part'); assert.equal(a.subGraphName, 'part');
  assert.equal(a.body.finalize, true); assert.equal(a.body.alsoShareSwm, true);
  assert.equal(a.shareEndpoint, `/api/knowledge-assets/${encodeURIComponent(a.name)}/swm/share`);
  assert.deepEqual(a.shareBody, { contextGraphId: 'cg', subGraphName: 'part' });
}));

test('preserve-batch keeps the complete multi-root payload in one named asset', () => temporary(dir => {
  const file = join(dir, 'plan'); const quads = [q('urn:a'), q('urn:b')];
  ok(run('plan-create', { contextGraphId: 'cg', quads }, { PLAN_FILE: file, NONCE: 'stable', EXTRA_FIELDS: '', DEVNET_PUBLISH_PRESERVE_BATCH: '1' }));
  const [meta, asset] = readCreatePlan(file);
  assert.equal(meta.count, 1); assert.deepEqual(asset.body.quads, quads);
  assert.deepEqual(asset.rootEntities, ['urn:a', 'urn:b']); assert.equal(asset.preserveBatch, true);
  assert.deepEqual(publishPlan([asset]).roots, []);
}));

test('complete create records preserve explicit options, share retries and escaped delimiters', () => temporary(dir => {
  const file = join(dir, 'plan');
  const quad = { ...q('urn:root'), object: JSON.stringify('tabs\tand newlines\n🙂') };
  ok(run('plan-create', { contextGraphId: 'cg', subGraphName: 'original', quads: [quad] },
    { PLAN_FILE: file, NONCE: 'fixed', EXTRA_FIELDS: '"subGraphName":"override","awaitCuratorAck":false,"extra":{"nested":true}' }));
  const [meta, asset] = readCreatePlan(file);
  assert.equal(meta.count, 1);
  assert.deepEqual(asset.body, { contextGraphId: 'cg', name: asset.name, quads: [quad],
    finalize: true, alsoShareSwm: true, subGraphName: 'override', awaitCuratorAck: false, extra: { nested: true } });
  assert.deepEqual(asset.shareBody, { contextGraphId: 'cg', subGraphName: 'override', awaitCuratorAck: false });
  assert.equal(asset.subGraphName, 'override');
  assert.deepEqual(asset.rootEntities, ['urn:root']);
}));

test('accepts only publish-ready shares and permits zero promoted rows only on share replay', () => temporary(dir => {
  const file = join(dir, 'responses'); writeFileSync(file, '');
  const valid = { swmShared: true, publishReady: true, shareOperationId: 'operation', promotedCount: 1 };
  for (const bad of [{ ...valid, error: 'failure' }, { ...valid, publishReady: false }, { ...valid, shareOperationId: '' }, { ...valid, promotedCount: 0 }]) {
    assert.equal(run('accept-share', bad, { RESPONSES_FILE: file, RESUME_SHARE: '0' }).status, 1);
  }
  assert.equal(readFileSync(file, 'utf8'), '');
  ok(run('accept-share', valid, { RESPONSES_FILE: file, RESUME_SHARE: '0' }));
  ok(run('accept-share', { ...valid, promotedCount: 0 }, { RESPONSES_FILE: file, RESUME_SHARE: '1' }));
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 2);
}));

test('only a sealed create with share-phase failures switches to share replay', () => {
  const sealed = { created: true, status: 'wm-sealed', errors: [{ phase: 'swm-share', error: 'busy' }] };
  ok(run('retry-share', sealed, { RESUME_SHARE: '0' }));
  for (const bad of [{ ...sealed, created: false }, { ...sealed, errors: [{ phase: 'write', error: 'busy' }] }, { error: 'busy' }]) {
    assert.equal(run('retry-share', bad, { RESUME_SHARE: '0' }).status, 1);
  }
  ok(run('retry-share', { error: 'busy' }, { RESUME_SHARE: '1' }));
});

test('appends to legacy pending state without dropping prior metadata or completed responses', () => temporary(dir => {
  const state = join(dir, 'state'); const assets = join(dir, 'assets');
  const old = { allResponses: [{ kaId: '1' }], rootEntities: ['urn:a'], publishNode: '2', pendingAssets: [{ name: 'old', root: 'urn:a' }], custom: true };
  writeFileSync(state, JSON.stringify(old)); writeFileSync(assets, JSON.stringify({ name: 'new', root: 'urn:b' }) + '\n');
  ok(run('append-pending', undefined, { STATE_FILE: state, ASSETS_FILE: assets }));
  assert.deepEqual(JSON.parse(readFileSync(state, 'utf8')), { ...old, pendingAssets: [...old.pendingAssets, { name: 'new', root: 'urn:b' }], assetNames: ['old', 'new'] });
  assert.equal(ok(run('load-node', undefined, {}, [state])), '2');
}));

test('plans ordered publish requests and batch metadata, with only the final asset clearing SWM', () => {
  const assets = [{ name: 'first', root: 'urn:a', subGraphName: 'part' }, { name: 'second', root: 'urn:b' }];
  const plan = publishPlan(assets, 'true', '"publishEpochs":3,"nested":{"flag":true}');
  assert.deepEqual(plan, { count: 2, roots: ['urn:a', 'urn:b'], names: ['first', 'second'], requests: [
    { endpoint: '/api/knowledge-assets/first/vm/publish', body: { contextGraphId: 'cg', subGraphName: 'part',
      options: { clearAfter: false, publishEpochs: 3, nested: { flag: true } } } },
    { endpoint: '/api/knowledge-assets/second/vm/publish', body: { contextGraphId: 'cg',
      options: { clearAfter: true, publishEpochs: 3, nested: { flag: true } } } },
  ] });
  assert.deepEqual(publishPlan(assets, 'false').requests.map(r => r.body.options.clearAfter), [false, false]);
  assert.deepEqual(publishPlan([assets[0]], 'true').requests[0].body.options, { clearAfter: true });
});

test('preserves subgraph and option precedence, escaping record delimiters and endpoint names', () => {
  const assets = [{ name: 'asset/with \tnewline\n', root: 'urn:a', subGraphName: 'pending' }];
  const request = publishPlan(assets, 'false', '"subGraphName":"override","clearAfter":true').requests[0];
  assert.equal(request.endpoint, '/api/knowledge-assets/asset%2Fwith%20%09newline%0A/vm/publish');
  assert.deepEqual(request.body, { contextGraphId: 'cg', subGraphName: 'override', options: { clearAfter: true } });
  assert.equal(publishPlan(assets, 'false', '"subGraphName":""').requests[0].body.subGraphName, 'pending');
  assert.deepEqual(publishPlan([]), { count: 0, roots: [], names: [], requests: [] });
});

test('preserves JSON transport defaults, newline formats and command-specific failure contracts', () => {
  const raw = (command, input) => spawnSync(process.execPath, [helper, command], { input, encoding: 'utf8' });
  assert.equal(ok(raw('plan-publish', '')), '0\t[]\t[]\n');
  for (const input of ['', 'not-json', '{}']) assert.equal(ok(raw('publish-count', input)), 'PARSE_ERR\n');
  for (const command of ['accept-share', 'retry-share']) {
    for (const input of ['', 'not-json', '{}']) {
      const result = raw(command, input);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.equal(result.stderr, '');
    }
  }
});
