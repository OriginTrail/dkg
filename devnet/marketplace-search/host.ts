import { readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Wallet, type HDNodeWallet } from 'ethers';
import { Store, namedNode } from 'oxigraph';
import {
  MockChainAdapter,
  marketplaceChainOf,
  SERVICE_CLASS_QUERY,
  type MarketplaceChainAdapter,
} from '@origintrail-official/dkg-chain';
import { encodeTypeScriptProgramBundle } from '@origintrail-official/dkg-core/typescript-program-bundle';
import {
  AccessKeys,
  Buyer,
  BuyerStore,
  Gateway,
  Router,
  Seller,
  DEFAULT_STOP_SERVING_SECONDS,
  serviceIdOf,
  signServiceOffer,
  signCallServiceOffer,
  callServiceIdOf,
  definitionDigestOf,
  grantsDigestOf,
  runCall,
  decodeMessage,
  encodeMessage,
  CallAnswerGone,
  type CallBackend,
  type CallServiceOffer,
  type GraphOperationDefinition,
  type ServiceOffer,
  type AccessKey,
} from '../../packages/marketplace/src/index.js';
import {
  TypeScriptProgramHost,
  type CompiledTypeScriptProgram,
} from '../../packages/semantic-runtime/src/typescript-programs.js';
import { SearchIndex, digest, matches, validateFilters, type Snapshot } from './search-index.js';
import { project } from './projection.js';
import { Journal } from './journal.js';
import { NS, MP, TYPE, iri, value, bindings } from './rdf.js';
import type { SearchRequest, SearchResponse, Filters } from './contracts.js';
import type {
  CoordinatorProfile,
  MarketplaceSearchCall,
  MarketplaceSearchOutcome,
} from './coordinator-contracts.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const GRANT = { children: [], maxCalls: 3, maxConcurrency: 2, timeoutMs: 15000 };
interface Provider {
  id: string;
  identityId: bigint;
  method: 'bm25' | 'vector';
  index: SearchIndex;
  definition: GraphOperationDefinition;
  offer: CallServiceOffer;
  seller: Seller;
  offerIri: string;
}
export class SearchPrototype {
  readonly store = new Store();
  readonly runtime = new TypeScriptProgramHost();
  readonly providers: Provider[] = [];
  readonly journal: Journal;
  profile!: CoordinatorProfile;
  snapshot!: Snapshot;
  gateway!: Gateway;
  private caller!: { key: AccessKey };
  private coordinator!: CompiledTypeScriptProgram;
  private goods: ServiceOffer[] = [];
  private mock!: MockChainAdapter;
  private router!: Router;
  private sends = 0;
  private indexes: SearchIndex[] = [];
  private constructor(readonly dir: string) {
    this.journal = new Journal(join(dir, 'executions.sqlite'));
  }
  static async create(dir: string, catalog = join(here, 'catalog.ttl')): Promise<SearchPrototype> {
    await mkdir(dir, { recursive: true });
    const app = new SearchPrototype(dir);
    try {
      await app.start(catalog);
      return app;
    } catch (error) {
      await app.close();
      throw error;
    }
  }
  private async bundle(entry: string, files: string[], extra: Record<string, string> = {}) {
    const sources = {
      ...Object.fromEntries(
        await Promise.all(files.map(async (name) => [name, await readFile(join(here, name), 'utf8')])),
      ),
      ...extra,
    };
    return encodeTypeScriptProgramBundle({ entry, files: sources }, (s) => digestSource(s));
  }
  private async start(catalog: string) {
    const source = await readFile(catalog, 'utf8');
    this.store.load(source, { format: 'text/turtle' });
    const buyerWallet = Wallet.createRandom();
    this.mock = new MockChainAdapter('mock:31337', buyerWallet.address);
    this.mock.setMockACKSigner(buyerWallet as unknown as Wallet);
    const base = marketplaceChainOf(this.mock)!;
    const wallets = [Wallet.createRandom(), Wallet.createRandom()];
    wallets.forEach((wallet, i) => this.mock.seedIdentity(wallet.address, BigInt(i + 11)));
    // Model Core membership explicitly; registering the buyer is not seller membership.
    this.mock.isShardingTableMember = async (id) => id === 11n || id === 12n;
    const chainFor = (wallet: HDNodeWallet, id: bigint): MarketplaceChainAdapter =>
      Object.assign(Object.create(base), {
        getIdentityId: async () => id,
        signTypedDataAs: async (
          address: string,
          domain: Parameters<HDNodeWallet['signTypedData']>[0],
          types: Parameters<HDNodeWallet['signTypedData']>[1],
          data: Parameters<HDNodeWallet['signTypedData']>[2],
        ) => {
          if (address.toLowerCase() !== wallet.address.toLowerCase()) throw new Error('WRONG_LOCAL_SIGNER');
          return wallet.signTypedData(domain, types, data);
        },
      });
    const { epoch } = await base.getEpochTimes();
    const domain = (await base.getMarketplaceContracts()).requestDomain;
    const concepts = bindings(this.store, `SELECT DISTINCT ?s WHERE {?s <${NS}task> ?task}`).map(
      (row) => row.s,
    );
    this.goods = await Promise.all(
      concepts.map((model) =>
        signServiceOffer(chainFor(wallets[0], 11n), wallets[0].address, domain, {
          seller: 11n,
          serviceId: serviceIdOf(model),
          serviceClass: 1,
          unit: 'token',
          model,
          provenance: 'upstream-claimed',
          peerId: 'prototype-goods',
          capacity: null,
          pricePerUnit: 1n,
          priceEpoch: epoch,
          validUntilEpoch: epoch + 1,
          withdrawn: false,
          signedAt: 1,
        }),
      ),
    );
    this.router = new Router({
      chain: base,
      offers: async () => this.goods,
      callOffers: async () => this.providers.map((p) => p.offer),
      quote: async (peer, services) => {
        const provider = this.providers.find((p) => p.offer.peerId === peer);
        if (!provider) throw new Error('NO_PROVIDER');
        return provider.seller.quote({ services });
      },
    });
    const verified = (await this.router.offersOf([epoch])).filter((o) => o.seller === 11n);
    this.snapshot = project(this.store, verified, digestSource(source));
    for (const [i, method] of (['bm25', 'vector'] as const).entries()) {
      const identityId = BigInt(i + 11),
        id = `urn:prototype:core:${identityId}`,
        index = new SearchIndex(join(this.dir, `${method}.sqlite`), method, this.snapshot.projectionDigest);
      this.indexes.push(index);
      index.build(this.snapshot);
      const source = await this.bundle('programs/retrieve.ts', ['programs/retrieve.ts', 'contracts.ts'], {
        'binding.json': JSON.stringify({
          tool: `urn:dkg:tool:search-${method}`,
          manifestDigest: index.manifestDigest,
        }),
      });
      const artifact = await this.runtime.compile(source);
      const grants = {
        tools: [`urn:dkg:tool:search-${method}`],
        maxCalls: 1,
        maxConcurrency: 1,
        timeoutMs: 10000,
        children: [],
      };
      const definition: GraphOperationDefinition = {
        kind: 'graph-operation',
        contextGraphId: 'prototype-marketplace',
        operationIri: `urn:prototype:operation:${method}`,
        programIri: `urn:prototype:program:${method}`,
        sourceHash: digestSource(source),
        grants,
        grantsDigest: grantsDigestOf(grants),
        name: `Prototype ${method}`,
        description: `Local ${method} index over ${this.snapshot.projectionDigest}`,
      };
      const backend: CallBackend = {
        describe: async () => definition,
        run: async (_definition, inputs, _limits, call) => {
          const existing = this.journal.db
            .prepare('SELECT definition,output FROM seller_runs WHERE request=?')
            .get(call.requestDigest);
          if (existing) {
            if (existing.definition !== definitionDigestOf(definition)) throw new Error('DEFINITION_CHANGED');
            return JSON.parse(String(existing.output));
          }
          if (call.repeat) throw new CallAnswerGone('No saved execution');
          if (!Array.isArray(inputs) || inputs.length !== 1) throw new Error('EXPECTED_SEARCH_REQUEST');
          const output = [
            await this.runtime.execute(artifact, JSON.stringify(inputs), grants, async (effect) => {
              if (effect.kind !== 'tool' || effect.tool !== grants.tools[0])
                throw new Error('TOOL_NOT_APPROVED');
              return index.search(effect.input as SearchRequest);
            }),
          ];
          this.journal.db
            .prepare('INSERT INTO seller_runs VALUES(?,?,?)')
            .run(call.requestDigest, definitionDigestOf(definition), JSON.stringify(output));
          return output;
        },
        recall: async (call) => {
          const row = this.journal.db
            .prepare('SELECT output FROM seller_runs WHERE request=?')
            .get(call.requestDigest);
          if (!row) throw new CallAnswerGone('No saved execution');
          return JSON.parse(String(row.output));
        },
      };
      const chain = chainFor(wallets[i], identityId);
      const seller = new Seller({
        chain,
        dir: join(this.dir, `seller-${id}`),
        signer: wallets[i].address,
        peerId: `prototype-${id}`,
        stopServingSeconds: DEFAULT_STOP_SERVING_SECONDS,
        tickSeconds: 300,
        services: [],
        calls: [
          { pricePerUnit: 10n, capacity: 2, timeoutMs: 30000, maxRows: 100, maxResultBytes: 65536, backend },
        ],
      });
      await seller.load();
      await seller.tick();
      if (!seller.gate.open) throw new Error('SELLER_NOT_CORE_READY');
      const offer = await signCallServiceOffer(chain, wallets[i].address, domain, {
        seller: identityId,
        serviceId: callServiceIdOf(definition),
        serviceClass: SERVICE_CLASS_QUERY,
        unit: 'call',
        kind: 'graph-operation',
        contextGraphId: definition.contextGraphId,
        target: definition.operationIri,
        definitionDigest: definitionDigestOf(definition),
        definition,
        maxRows: 100,
        maxResultBytes: 65536,
        timeoutMs: 30000,
        capacity: 2,
        peerId: `prototype-${id}`,
        pricePerUnit: 10n,
        priceEpoch: epoch,
        validUntilEpoch: epoch + 1,
        withdrawn: false,
        signedAt: 1,
      });
      this.providers.push({
        id,
        identityId,
        method,
        index,
        definition,
        offer,
        seller,
        offerIri: 'urn:prototype:search-offer:' + digest([id, offer.serviceId, offer.signature]),
      });
    }
    // One search seller per concrete service in this prototype: no claim of implementing arbitrary replica pinning.
    if (new Set(this.providers.map((p) => p.offer.serviceId)).size !== this.providers.length)
      throw new Error('AMBIGUOUS_PROTOTYPE_ROUTE');
    const buyer = new Buyer({
      chain: base,
      store: new BuyerStore(join(this.dir, 'buyer')),
      config: { enabled: true, buyerWallet: buyerWallet.address, prefundLeadSeconds: 7200, tickSeconds: 300 },
    });
    await buyer.fund({
      epoch,
      source: { kind: 'wallet' },
      services: this.providers.map((p) => ({
        serviceId: p.offer.serviceId,
        serviceClass: SERVICE_CLASS_QUERY,
        value: 100000n,
        maxPricePerUnit: 100n,
      })),
    });
    const keys = new AccessKeys(join(this.dir, 'buyer'));
    this.gateway = new Gateway({
      chain: base,
      buyerWallet: buyerWallet.address,
      store: buyer.store,
      router: this.router,
      keys,
      send: async (peer, payload) => {
        this.sends++;
        const provider = this.providers.find((p) => p.offer.peerId === peer);
        if (!provider) throw new Error('UNKNOWN_PROVIDER');
        return encodeMessage(await provider.seller.serve(decodeMessage(payload), 'prototype-buyer'));
      },
      modelOf: async () => undefined,
    });
    await this.gateway.load();
    this.caller = {
      key: (
        await keys.make(
          {
            label: 'local-search-prototype',
            budget: 1000000n,
            services: this.providers.map((p) => p.offer.serviceId),
            rps: 100,
            expiresAt: null,
          },
          0,
        )
      ).key,
    };
    const policy = {
      iri: 'urn:prototype:profile',
      discoverySelector: 'prototype-search',
      discoveryQueryIri: 'urn:prototype:query',
      corpus: 'urn:prototype:corpus',
      projectionDigest: this.snapshot.projectionDigest,
      snapshotPublisher: 'urn:prototype:publisher',
      trustedProviders: this.providers.map((p) => p.id),
      maxSnapshotAgeMs: 60000,
      maxResultLimit: 20,
      candidateLimit: 40,
      rrfK: 60,
      channels: this.providers.map((p) => ({
        method: p.method,
        manifestDigest: p.index.manifestDigest,
        weight: 1,
        maxChargeWei: '100',
      })),
    };
    this.profile = { ...policy, digest: digest(policy) };
    this.publishDiscovery();
    this.coordinator = await this.runtime.compile(
      await this.bundle('programs/coordinator.ts', [
        'programs/coordinator.ts',
        'programs/rrf.ts',
        'contracts.ts',
        'coordinator-contracts.ts',
      ]),
    );
  }
  private publishDiscovery() {
    for (const p of this.providers) {
      const base = `urn:prototype:search:${p.id}:`,
        profile = base + 'profile',
        operation = base + 'operation',
        implementation = base + 'implementation',
        manifest = base + 'manifest',
        state = base + 'state';
      iri(this.store, profile, TYPE, NS + 'SearchCapabilityProfile');
      iri(this.store, profile, MP + 'describesOffer', p.offerIri);
      iri(this.store, profile, NS + 'operation', operation);
      value(this.store, p.offerIri, MP + 'serviceId', p.offer.serviceId);
      iri(this.store, operation, NS + 'provider', p.id);
      iri(this.store, operation, NS + 'implementation', implementation);
      iri(this.store, implementation, NS + 'indexManifest', manifest);
      iri(this.store, manifest, NS + 'corpus', this.profile.corpus);
      value(this.store, manifest, NS + 'manifestDigest', p.index.manifestDigest);
      value(this.store, manifest, NS + 'projectionDigest', this.snapshot.projectionDigest);
      iri(this.store, manifest, NS + 'method', NS + (p.method === 'bm25' ? 'BM25' : 'Cosine'));
      iri(this.store, state, TYPE, NS + 'IndexState');
      iri(this.store, state, NS + 'provider', p.id);
      iri(this.store, state, NS + 'indexManifest', manifest);
      value(this.store, state, NS + 'ready', true);
      iri(this.store, state, NS + 'sourceRevisionManifest', this.snapshot.ref);
      iri(this.store, state, NS + 'snapshotPublisher', this.profile.snapshotPublisher);
      value(this.store, state, NS + 'snapshotSequence', 1);
    }
  }
  private async call(input: MarketplaceSearchCall): Promise<MarketplaceSearchOutcome> {
    const p = this.providers.find(
      (p) =>
        p.id === input.target.provider &&
        p.offer.serviceId === input.target.serviceId &&
        p.offerIri === input.target.offerIri,
    );
    if (input.profileDigest !== this.profile.digest || input.profileIri !== this.profile.iri || !p)
      return { status: 'rejected', code: 'NOT_AUTHORIZED' };
    validateFilters(input.inputs.filters);
    if (
      input.target.projectionDigest !== this.snapshot.projectionDigest ||
      input.target.corpus !== this.profile.corpus ||
      input.target.snapshotPublisher !== this.profile.snapshotPublisher ||
      input.inputs.expectedManifestDigest !== p.index.manifestDigest ||
      input.target.manifestDigest !== p.index.manifestDigest ||
      input.inputs.requiredSnapshotRef !== input.target.snapshotRef
    )
      throw new Error('SEARCH_CONTRACT_MISMATCH');
    if (!p.index.ready(input.target.snapshotRef, this.profile.maxSnapshotAgeMs))
      return { status: 'rejected', code: 'INDEX_NOT_READY' };
    const { epoch } = await this.gateway.chain.getEpochTimes();
    const verified = await this.router.callOffersOf([epoch]);
    if (
      !verified.some(
        (o) =>
          o.serviceId === p.offer.serviceId && o.seller === p.identityId && o.signature === p.offer.signature,
      )
    )
      return { status: 'rejected', code: 'OFFER_CHANGED' };
    if (!(await this.gateway.chain.isShardingTableMember(p.identityId)))
      return { status: 'rejected', code: 'NOT_AUTHORIZED' };
    if (BigInt(input.maxChargeWei) < p.offer.pricePerUnit || BigInt(input.maxChargeWei) > 100n)
      return { status: 'rejected', code: 'BUDGET_EXCEEDED' };
    // Local immutable indexes have no deletion/GC; this process retains the generation throughout the call.
    // Distributed quote leases and durable GC-effect-to-gateway origins are future daemon integration.
    const answer = await runCall(this.gateway, this.caller, {
      service: p.offer.serviceId,
      inputs: [input.inputs],
    });
    const body = answer.body as {
      output?: string[];
      marketplace?: { callId: string; seller: number; value: string };
      problem?: string;
    };
    if (answer.status !== 200 || !body.output || !body.marketplace)
      throw new Error('MARKETPLACE_OUTCOME_REQUIRES_RECONCILIATION');
    if (BigInt(body.marketplace.seller) !== p.identityId) throw new Error('WRONG_SEARCH_SELLER');
    const response = JSON.parse(body.output[0]) as SearchResponse;
    if (
      response.manifestDigest !== p.index.manifestDigest ||
      response.sourceRevisionManifest !== input.inputs.requiredSnapshotRef
    )
      throw new Error('INVALID_SEARCH_RESPONSE');
    for (const hit of response.hits) {
      const doc = this.snapshot.documents.find((d) => d.documentKey === hit.documentKey);
      if (!doc || doc.sourceRevision !== hit.sourceRevision || !matches(doc, input.inputs.filters))
        throw new Error('INVALID_SEARCH_HIT');
    }
    return {
      status: 'succeeded',
      response,
      evidence: {
        callId: body.marketplace.callId,
        receiptRef: 'urn:prototype:buyer-ledger:' + body.marketplace.callId,
        chargedWei: body.marketplace.value,
      },
    };
  }
  async search(
    requestId: string,
    request: { text: string; filters: Filters; limit: number },
    queryDigest?: string,
  ) {
    validateFilters(request.filters);
    if (!request.text.trim() || request.limit < 1 || request.limit > 20 || !Number.isInteger(request.limit))
      throw new Error('INVALID_REQUEST');
    const input = { ...request, profile: this.profile };
    const previous = this.journal.begin(requestId, {
      input,
      queryDigest,
      sourceHash: digestSource(this.coordinator.source),
    });
    if (previous) return { replayed: true, result: previous.replay, counts: this.counts() };
    try {
      const result = JSON.parse(
        await this.runtime.execute(this.coordinator, JSON.stringify([input]), GRANT, async (effect) => {
          if (effect.kind !== 'tool') throw new Error('CHILD_NOT_APPROVED');
          return this.journal.effect(requestId, effect.id, effect.tool, effect.input, async () => {
            if (effect.tool === 'urn:dkg:tool:query') {
              if (
                JSON.stringify(effect.input) !== JSON.stringify({ selector: this.profile.discoverySelector })
              )
                throw new Error('QUERY_NOT_APPROVED');
              return {
                queryIri: this.profile.discoveryQueryIri,
                result: {
                  type: 'bindings',
                  bindings: bindings(this.store, await readFile(join(here, 'discover.rq'), 'utf8')),
                },
              };
            }
            if (effect.tool === 'urn:dkg:tool:marketplace-call')
              return this.call(effect.input as MarketplaceSearchCall);
            throw new Error('TOOL_NOT_APPROVED');
          });
        }),
      ) as {
        status: string;
        hits: Array<{ documentKey: string; serviceId: string; seller: string }>;
        partial: boolean;
        [key: string]: unknown;
      };
      const { epoch } = await this.gateway.chain.getEpochTimes();
      const current = await this.router.offersOf([epoch]);
      const seen = new Set<string>();
      const before = result.hits.length;
      const eligible = [];
      for (const hit of result.hits) {
        const offer = current.find((o) => o.serviceId === hit.serviceId && String(o.seller) === hit.seller);
        const doc = this.snapshot.documents.find((d) => d.documentKey === hit.documentKey);
        const currentIri = offer
          ? 'urn:prototype:offer:' + digest([hit.documentKey, offer.signedAt, offer.signature])
          : null;
        if (
          !offer ||
          !doc ||
          currentIri !== doc.offerIri ||
          !(await this.gateway.chain.isShardingTableMember(offer.seller))
        ) {
          result.partial = true;
          continue;
        }
        if (!seen.has(hit.serviceId)) {
          seen.add(hit.serviceId);
          eligible.push(hit);
        }
      }
      result.hits = eligible.slice(0, request.limit);
      // Requested truncation is not partial coverage; invalidated candidates are.
      result.executionIri = 'urn:prototype:execution:' + encodeURIComponent(requestId);
      result.candidatePoolSize = before;
      this.journal.finish(requestId, result);
      return { replayed: false, result, counts: this.counts() };
    } catch (error) {
      this.journal.interrupt(requestId);
      throw error;
    }
  }
  counts() {
    return { ...this.journal.counts(), marketplaceTransmissions: this.sends };
  }
  async close() {
    await this.runtime.stop();
    for (const index of this.indexes) index.close();
    this.journal.close();
  }
}
import { createHash } from 'node:crypto';
function digestSource(source: string) {
  return createHash('sha256').update(source).digest('hex');
}
