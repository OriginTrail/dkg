// SPDX-License-Identifier: Apache-2.0
/** An asset with half an escape pair, written, shared and published by one node. */
import { expect, it } from 'vitest';
import { createAgent, CG_ID, registerGraph, writeDraft } from './_helpers/memory-layers.js';

const say = (what: string, value: unknown) => process.stderr.write(`LOOK publish ${what} ${JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? String(v) : v))?.slice(0, 700)}\n`);
it.each([['plain', '"party"'], ['pair', String.raw`"party \uD83C\uDF89"`], ['letters', '"party \u{1F389} café"'], ['half', String.raw`"party \uD83C"`]])('publishes %s', async (name, object) => {
  const agent = await createAgent(`Half${name}`);
  await registerGraph(agent, `Half ${name}`);
  const step = async (what: string, work: () => Promise<unknown>) => {
    try { const value = await work() as any; say(`${name}: ${what}`, { ok: true, status: value?.status, ready: value?.publishReady }); return true; }
    catch (error) { say(`${name}: ${what}`, { ok: false, error: String((error as Error).message).slice(0, 400) }); return false; }
  };
  const done = await step('draft', () => writeDraft(agent, name, [{ subject: `urn:half:${name}`, predicate: 'http://schema.org/name', object }] as any))
    && await step('share', () => agent.assertion.promote(CG_ID, name)) && await step('publish', () => agent.publishFromFinalizedAssertion(CG_ID, name, { clearSharedMemoryAfter: false }));
  for (const options of [{ view: 'verifiable-memory' as const }, { graphSuffix: '_shared_memory' as const }]) {
    const read = await agent.query(`SELECT ?name WHERE { <urn:half:${name}> <http://schema.org/name> ?name }`, { contextGraphId: CG_ID, ...options }).then((r) => r.bindings.map((b) => b['name']), String);
    say(`${name}: read ${JSON.stringify(options)}`, read);
  }
  if (name !== 'half') expect(done).toBe(true);
}, 120_000);
