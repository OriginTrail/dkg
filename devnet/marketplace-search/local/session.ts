import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { executeSearchQuery, parseSearchQuery } from '../query.js';
import type { MarketplaceSearchOutcome } from '../coordinator-contracts.js';
import { BuyerSearch } from './coordinator.js';
import { active, call, offerIri } from './market.js';
import { price, read, sha } from './approve.js';
import { documentSource } from './documents.js';
import { type items, total } from './invoice.js';
import { countCalls, subscription } from './funding.js';
import { evidence } from './proof.js';

export const promptText = 'extract line items from Serbian invoices';

// Use the registered RFC mapping. Only the request text, layout and invocation
// ID change. The exact string shown in the terminal is sent to the bridge.
export function exampleQuery() {
  return read('search.rq')
    .replace(parseSearchQuery(read('search.rq')).requestId, randomUUID())
    .replace('Serbian invoice line items', promptText)
    .replace('WHERE {\n  SERVICE', 'WHERE { SERVICE')
    .replace('  }\n}', '  } }')
    .replace(/;\n      (search:serviceId|search:label |search:partial )/g, '; $1')
    .replace(')\nLIMIT', ') LIMIT');
}

export async function performSearch(app: BuyerSearch, source: string) {
  const { requestId } = parseSearchQuery(source);
  const funding = await subscription(app.chain, app.deployment);
  const before = await countCalls(funding.epoch);
  const response = await executeSearchQuery(app, source);
  const after = await countCalls(funding.epoch);
  const results = app.journal.db
    .prepare("SELECT output FROM effects WHERE execution=? AND tool=? AND status='completed' ORDER BY id")
    .all(requestId, 'urn:dkg:tool:marketplace-call')
    .map((x) => JSON.parse(String(x.output)) as MarketplaceSearchOutcome);
  const channels = await Promise.all(
    response.result.channels.map(async (channel) => {
      const provider = app.deployment.providers.find((p) => p.method === channel.method);
      const id = channel.evidence?.callId;
      const result = results.find((r) => r.status === 'succeeded' && r.evidence.callId === id);
      if (!provider || !id || result?.status !== 'succeeded')
        throw new Error('Incomplete channel ' + channel.method);
      const receipt = await evidence(app.chain, funding, {
        callId: id,
        serviceId: provider.serviceId,
        seller: Number(provider.provider.split(':').at(-1)),
      });
      return { method: channel.method, receipt, hits: result.response.hits };
    }),
  );
  if (
    response.result.status !== 'succeeded' ||
    response.result.partial ||
    channels.length !== 2 ||
    after - before !== (response.replayed ? 0 : channels.length)
  )
    throw new Error('Expected two complete search channels');
  return { requestId, source, before, after, channels, ...response };
}
type Search = Awaited<ReturnType<typeof performSearch>>;

export async function replaySearch(app: BuyerSearch, search: Search) {
  const retry = await executeSearchQuery(app, search.source);
  if (
    !retry.replayed ||
    !isDeepStrictEqual(retry.bindings, search.bindings) ||
    !isDeepStrictEqual(retry.result, search.result)
  )
    throw new Error('Replay differs from the first execution');
  const changed = search.source.replace(promptText, 'return the invoice total');
  let conflict = '';
  try {
    await executeSearchQuery(app, changed);
  } catch (err) {
    if (!(err instanceof Error) || err.message !== 'REQUEST_ID_CONFLICT') throw err;
    conflict = err.message;
  }
  const after = await countCalls(app.deployment.epoch);
  if (!conflict || after !== search.after) throw new Error('Unexpected conflict or retry behavior');
  return { replayed: retry.replayed, sameBindings: true, conflict, before: search.after, after };
}

// Explicit action, separate from SELECT. This walkthrough only authorizes the
// known parser against the sample. A new winner must never receive the file.
export async function runInvoice(app: BuyerSearch, search: Search, invoice: string) {
  const selected = search.bindings[0];
  const offers = await active(app.chain);
  const eligible = offers.filter(
    (o) =>
      o.serviceId === selected?.serviceId &&
      String(o.seller) === selected.seller &&
      offerIri(o) === selected.offer,
  );
  const [offer] = eligible;
  if (
    eligible.length !== 1 ||
    offer.target !== 'urn:local:operation:invoice-items' ||
    offer.definition.kind !== 'graph-operation' ||
    offer.definition.sourceHash !== sha(documentSource('items')) ||
    offer.pricePerUnit !== price ||
    invoice !== read('local/invoice.txt')
  )
    throw new Error('Document service or input not approved');
  const funding = await subscription(app.chain, app.deployment);
  const key = 'invoice:' + search.requestId;
  const approval = {
    service: offer.serviceId,
    offer: offerIri(offer),
    file: sha(invoice),
    subscription: funding.id,
  };
  const before = await countCalls(funding.epoch);
  const previous = app.journal.begin(key, approval);
  if (previous) return { ...(previous.replay as InvoiceResult), replayed: true, before, after: before };
  try {
    const answer = await call(offer, [invoice]);
    if (!Array.isArray(answer.output) || answer.output.length !== 1)
      throw new Error('Invoice service failed');
    const output: ReturnType<typeof items> = JSON.parse(answer.output[0]);
    const stated = total(invoice).totalRsd;
    if (
      !output.items.length ||
      output.totalRsd !== stated ||
      output.items.reduce((s, i) => s + Math.round(i.unitRsd * 100) * i.quantity, 0) !==
        Math.round(stated * 100)
    )
      throw new Error('Extracted items do not reconcile with the printed total');
    const receipt = await evidence(app.chain, funding, {
      serviceId: offer.serviceId,
      callId: answer.id,
      seller: Number(offer.seller),
    });
    const after = await countCalls(funding.epoch);
    if (after !== before + 1) throw new Error('Unexpected invoice call count');
    const result = { output, receipt, stated, before, after, replayed: false };
    app.journal.finish(key, result);
    return result;
  } catch (err) {
    app.journal.interrupt(key);
    throw err;
  }
}

type InvoiceResult = {
  output: ReturnType<typeof items>;
  receipt: Awaited<ReturnType<typeof evidence>>;
  stated: number;
};
