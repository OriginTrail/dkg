import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseSearchQuery } from '../query.js';
import { chain, home, json } from './network.js';
import { subscription } from './funding.js';
import { evidence, verifySettlement } from './proof.js';
import { stateFile, type Deployment } from './providers.js';
import { read, sha } from './approve.js';
import { searchMapping } from '../mapping.js';
import { digest } from '../search-index.js';

// A saved report is never interpreted as an instruction to invoke a service.
// This command reads the local journals and the original deployment only.
const path = process.argv[2];
if (!path) throw new Error('Provide the path to the walkthrough JSON report');
const report = json(path);
const plan = parseSearchQuery(report.source);
const deployment: Deployment = json(stateFile);
const c = await chain();
try {
  const funding = await subscription(c, deployment);
  assert.deepEqual(report.funding, funding);
  assert.equal(report.network.chainId, 31337);
  assert.equal(report.network.hub, c.hubAddress);
  assert.equal(report.network.blockHash, (await c.rpc.getBlock(report.network.block))?.hash);
  assert.equal(report.network.settlement, await c.settlement.getAddress());
  assert.deepEqual(report.assets, [deployment.proof, deployment.searchProof]);
  assert.deepEqual(report.coordinator, deployment.coordinator);
  assert.equal(report.snapshot, deployment.data.ref);
  for (const asset of report.assets) {
    const observed = await c.rpc.getTransactionReceipt(asset.tx);
    assert.equal(observed?.status, 1);
    assert.equal(observed?.blockNumber, asset.block);
  }
  const db = new DatabaseSync(join(home, 'search.sqlite'), { readOnly: true });
  try {
    const completed = (id: string, input: unknown) => {
      const row = db.prepare("SELECT input,result FROM executions WHERE id=? AND status='completed'").get(id);
      assert.ok(row, 'Missing completed operation ' + id);
      assert.equal(row.input, digest(input), 'Request does not match the completed invocation');
      return JSON.parse(String(row.result));
    };
    const search = completed(plan.requestId, {
      input: { ...plan.request, profile: deployment.profile },
      queryDigest: digest([searchMapping.digest, report.source]),
      coordinator: deployment.coordinator,
      subscription: funding.id,
      buyer: funding.buyer,
    });
    assert.equal(report.search.requestId, plan.requestId);
    assert.deepEqual(report.profile, deployment.profile);
    assert.deepEqual(report.providers, deployment.providers);
    const effects = db
      .prepare("SELECT output FROM effects WHERE execution=? AND tool=? AND status='completed'")
      .all(plan.requestId, 'urn:dkg:tool:marketplace-call')
      .map((r) => JSON.parse(String(r.output)));
    assert.equal(effects.length, 2);
    assert.equal(search.executionIri, plan.executionIri);
    assert.equal(report.search.source, report.source);
    assert.deepEqual(search, report.search.result);
    assert.deepEqual(plan.materialize(search), report.search.bindings);
    const [selected] = report.search.bindings;
    const invoice = completed('invoice:' + plan.requestId, {
      service: selected.serviceId,
      offer: selected.offer,
      file: sha(report.invoice),
      subscription: funding.id,
    });
    assert.deepEqual(invoice, report.document);
    assert.equal(invoice.receipt.serviceId, report.search.bindings[0].serviceId);
    assert.equal(report.invoice, read('local/invoice.txt'));
    assert.equal(report.search.after - report.search.before, 2);
    assert.equal(report.replay.before, report.search.after);
    assert.equal(report.replay.after, report.replay.before);
    assert.equal(report.after - report.search.before, 3);
    const proofs = [];
    for (const provider of deployment.providers) {
      const channel = report.search.channels.find((x: { method: string }) => x.method === provider.method);
      const call = search.channels.find((x: { method: string }) => x.method === provider.method);
      const receipt = await evidence(c, funding, {
        callId: call.evidence.callId,
        serviceId: provider.serviceId,
        seller: Number(provider.provider.split(':').at(-1)),
      });
      const effect = effects.find((e) => e.evidence?.callId === receipt.callId);
      assert.equal(effect?.status, 'succeeded');
      assert.deepEqual(channel.hits, effect.response.hits);
      assert.deepEqual(channel.receipt, receipt);
      proofs.push(receipt);
    }
    proofs.push(await evidence(c, funding, invoice.receipt));
    const settlement = await verifySettlement(c, funding, proofs, report.network.block + 1);
    assert.deepEqual(report.settlement, settlement);
    console.log('Verified search', plan.requestId);
    for (const g of settlement.groups) console.log('Core', g.seller, 'block', g.block, g.tx);
    console.log('Matched', settlement.matched, 'calls and', settlement.totalTrac, 'local test TRAC.');
  } finally {
    db.close();
  }
} finally {
  c.rpc.destroy();
}
