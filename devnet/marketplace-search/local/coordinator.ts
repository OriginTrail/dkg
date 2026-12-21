import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { TypeScriptProgramHost } from '@origintrail-official/dkg-semantic-runtime';
import { parseRdfLiteralTerm } from '@origintrail-official/dkg-rdf-utils';
import type { SearchResponse } from '../contracts.js';
import { BeforeDispatch, validText, type SearchInput as Request, type SearchResult } from '../boundary.js';
import type { MarketplaceSearchCall, MarketplaceSearchOutcome } from '../coordinator-contracts.js';
import { searchMapping } from '../mapping.js';
import { matches } from '../features.js';
import { digest } from '../search-index.js';
import { Journal } from '../journal.js';
import { LocalNode, buyer, marketGraph, home, json, type Chain } from './network.js';
import { price, read, sha } from './approve.js';
import { coreIri } from './knowledge.js';
import { active, call, offerIri, query, services } from './market.js';
import { coordinatorBundle, stateFile, type Deployment } from './providers.js';
import { subscription } from './funding.js';

export async function discover(node: LocalNode, d: Deployment) {
  const source = read('discover.rq');
  if (sha(source) !== d.discovery) throw new Error('DISCOVERY_QUERY_CHANGED');
  const rows = await query(node, source);
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([name, term]) => {
        const lexical = term.startsWith('"') ? parseRdfLiteralTerm(term)?.value : term;
        if (!lexical) throw new Error('INVALID_DISCOVERY_TERM');
        return [name, lexical];
      }),
    ),
  );
}

// The devnet buyer host only grants a pinned VM query and two bounded
// marketplace calls. Seller execution, quoting and payment stay in the daemons.
export class BuyerSearch {
  readonly edge = new LocalNode(buyer);
  readonly vm = new TypeScriptProgramHost();
  readonly journal = new Journal(join(home, 'search.sqlite'));
  readonly deployment: Deployment = json(stateFile);
  readonly profile = this.deployment.profile;
  constructor(readonly chain: Chain) {}
  private async authorize() {
    const { coordinator, profile, data } = this.deployment;
    const { address, computer } = await this.edge.agent();
    const { digest: pin, ...policy } = profile;
    if (
      pin !== digest(policy) ||
      data.ref !== 'urn:dkg:search:snapshot:' + digest({ ...data, ref: undefined }) ||
      address !== coordinator.author ||
      coordinator.graphId !== marketGraph ||
      coordinator.mapping !== searchMapping.digest ||
      coordinator.sourceHash !== sha(coordinatorBundle())
    )
      throw new Error('REGISTRATION_CHANGED');
    const stored = await computer.programs.getSource(coordinator);
    if (
      sha(stored.source) !== coordinator.sourceHash ||
      stored.sourceHash !== coordinator.sourceHash ||
      stored.authorAgentAddress.toLowerCase() !== address.toLowerCase()
    )
      throw new Error('COORDINATOR_NOT_APPROVED');
    const funding = await subscription(this.chain, this.deployment);
    const inventory = await services();
    if (
      !this.deployment.providers.some((p) => inventory.some((s) => s.service_id === p.serviceId && s.funded))
    )
      throw new Error('NO_SEARCH_ALLOWANCE');
    return { funding, source: stored.source };
  }

  private async invoke(input: MarketplaceSearchCall, request: Request): Promise<MarketplaceSearchOutcome> {
    const { data, providers, profile } = this.deployment;
    const { target, inputs } = input;
    const p = providers.find(
      (p) =>
        p.method === target.method &&
        p.provider === target.provider &&
        p.serviceId === target.serviceId &&
        p.offerIri === target.offerIri,
    );
    if (
      !p ||
      input.profileDigest !== profile.digest ||
      input.profileIri !== profile.iri ||
      target.projectionDigest !== data.projectionDigest ||
      target.corpus !== profile.corpus ||
      target.snapshotPublisher !== profile.snapshotPublisher ||
      target.snapshotSequence !== 1 ||
      target.snapshotRef !== data.ref ||
      target.manifestDigest !== p.manifestDigest ||
      !isDeepStrictEqual(inputs, {
        text: request.text,
        filters: request.filters,
        limit: profile.candidateLimit,
        requiredSnapshotRef: data.ref,
        expectedManifestDigest: p.manifestDigest,
      })
    )
      return { status: 'rejected', code: 'NOT_AUTHORIZED' };
    const block = await this.chain.rpc.getBlock('latest');
    const age = (block?.timestamp ?? 0) * 1000 - Date.parse(data.createdAt);
    if (!Number.isFinite(age) || age < 0 || age > profile.maxSnapshotAgeMs)
      return { status: 'rejected', code: 'INDEX_NOT_READY' };
    const offers = (await active(this.chain)).filter((o) => o.serviceId === p.serviceId);
    const offer = offers[0];
    if (
      offers.length !== 1 ||
      coreIri(offer.seller) !== p.provider ||
      offerIri(offer) !== p.offerIri ||
      offer.definition.kind !== 'graph-operation' ||
      offer.definition.sourceHash !== p.sourceHash
    )
      return { status: 'rejected', code: 'OFFER_CHANGED' };
    if (BigInt(input.maxChargeWei) !== price || offer.pricePerUnit !== price)
      return { status: 'rejected', code: 'BUDGET_EXCEEDED' };
    let answer;
    try {
      answer = await call(offer, [inputs]);
    } catch (error) {
      if (error instanceof BeforeDispatch) return error.outcome();
      throw error;
    }
    const evidence = {
      callId: answer.id,
      receiptRef: 'urn:dkg:marketplace:call:' + answer.id,
      chargedWei: answer.marketplace.value,
    };
    if (!Array.isArray(answer.output)) return { status: 'failed', code: 'EXECUTION_FAILED', evidence };
    try {
      if (answer.output.length !== 1) throw new Error('INVALID_OUTPUT');
      const result: SearchResponse = JSON.parse(answer.output[0]);
      if (
        result.sourceRevisionManifest !== data.ref ||
        result.generation !== p.generation ||
        result.method !== p.method ||
        result.manifestDigest !== p.manifestDigest ||
        typeof result.partial !== 'boolean' ||
        !Array.isArray(result.hits) ||
        result.hits.length > inputs.limit
      )
        throw new Error('INVALID_RESULT');
      const keys = new Set<string>();
      for (const [i, hit] of result.hits.entries()) {
        const doc = data.documents.find((d) => d.documentKey === hit.documentKey);
        if (
          !doc ||
          keys.has(doc.documentKey) ||
          hit.rank !== i + 1 ||
          !Number.isFinite(hit.score) ||
          hit.label !== doc.label ||
          hit.serviceId !== doc.serviceId ||
          hit.seller !== doc.seller ||
          hit.sourceRevision !== doc.sourceRevision ||
          hit.offerIri !== doc.offerIri ||
          !matches(doc, request.filters)
        )
          throw new Error('INVALID_HIT');
        keys.add(doc.documentKey);
      }
      return { status: 'succeeded', response: result, evidence };
    } catch {
      return { status: 'failed', code: 'INVALID_OUTPUT', evidence };
    }
  }

  async search(requestId: string, request: Request, queryDigest: string) {
    if (!validText(request.text)) throw new Error('INVALID_REQUEST');
    const { funding, source } = await this.authorize();
    const { profile, coordinator } = this.deployment;
    const input = { ...request, profile };
    const run = { input, queryDigest, coordinator, subscription: funding.id, buyer: funding.buyer };
    const previous = this.journal.begin(requestId, run);
    if (previous) return { replayed: true, result: previous.replay as SearchResult };
    try {
      const used = new Set<string>();
      const artifact = await this.vm.compile(source);
      const output = await this.vm.execute(
        artifact,
        JSON.stringify([input]),
        { children: [], maxCalls: 3, maxConcurrency: 2, timeoutMs: 100000 },
        async (effect) => {
          if (effect.kind !== 'tool') throw new Error('CHILD_NOT_APPROVED');
          return this.journal.effect(requestId, effect.id, effect.tool, effect.input, async () => {
            if (
              effect.tool === 'urn:dkg:tool:query' &&
              isDeepStrictEqual(effect.input, { selector: profile.discoverySelector })
            )
              return {
                queryIri: profile.discoveryQueryIri,
                result: { type: 'bindings', bindings: await discover(this.edge, this.deployment) },
              };
            if (effect.tool !== 'urn:dkg:tool:marketplace-call') throw new Error('TOOL_NOT_APPROVED');
            const call = effect.input as MarketplaceSearchCall;
            if (used.has(call.target.method)) throw new Error('DUPLICATE_CHANNEL');
            used.add(call.target.method);
            return this.invoke(call, request);
          });
        },
      );
      const result: SearchResult = JSON.parse(output);
      const current = await active(this.chain);
      result.candidatePoolSize = result.hits.length;
      const seen = new Set<string>();
      result.hits = result.hits
        .filter((hit) => {
          const eligible = current.some(
            (o) =>
              o.serviceId === hit.serviceId &&
              String(o.seller) === hit.seller &&
              offerIri(o) === hit.offerIri,
          );
          if (!eligible) result.partial = true;
          if (!eligible || seen.has(hit.serviceId)) return false;
          seen.add(hit.serviceId);
          return true;
        })
        .slice(0, request.limit);
      result.executionIri = 'urn:sr:execution:' + requestId;
      this.journal.finish(requestId, result);
      return { replayed: false, result };
    } catch (e) {
      // A transport failure after dispatch has an unknown cost. Do not
      // convert that state to a successful empty list or retry the call.
      this.journal.interrupt(requestId);
      throw e;
    }
  }
  async close() {
    await this.vm.stop();
    this.journal.close();
  }
}
