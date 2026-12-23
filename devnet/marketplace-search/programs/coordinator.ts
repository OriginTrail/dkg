/**
 * Search orchestration shared by the devnet buyer and the offline test host.
 * Each host implements the proposed marketplace tool under its own policy.
 * Upload as a bundle with ../contracts.ts, ../coordinator-contracts.ts and ./rrf.ts.
 * Host validates the approved profile before invocation and every marketplace boundary.
 */
import { invoke_tool, map, pipe } from '@origintrail-official/dkg-graph-computer/program';
import { run as fuse } from './rrf.ts';
import type { SearchResponse } from '../contracts.ts';
import type {
  CoordinatorInput,
  ProviderCandidate,
  MarketplaceSearchCall,
  MarketplaceSearchOutcome,
  ChannelReport,
  Method,
} from '../coordinator-contracts.ts';

const METHODS: Method[] = ['bm25', 'vector'];
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function decodeCandidates(value: unknown, queryIri: string): ProviderCandidate[] {
  const output = value as { queryIri: string; result: { bindings: Array<Record<string, unknown>> } };
  if (
    output?.queryIri !== queryIri ||
    !Array.isArray(output.result?.bindings) ||
    output.result.bindings.length > 64
  )
    throw new Error('INVALID_DISCOVERY_OUTPUT');
  return output.result.bindings.map((row) => {
    const field = (key: string): string => {
      const term = row[key];
      const text = typeof term === 'string' ? term : (term as { value?: unknown })?.value;
      if (typeof text !== 'string' || !text) throw new Error('INVALID_DISCOVERY_TERM');
      return text;
    };
    const method = field('method');
    const sequence = field('snapshotSequence');
    if (
      !METHODS.includes(method as Method) ||
      !/^[0-9]+$/.test(sequence) ||
      !Number.isSafeInteger(Number(sequence))
    )
      throw new Error('INVALID_DISCOVERY_TERM');
    return {
      method: method as Method,
      snapshotSequence: Number(sequence),
      provider: field('provider'),
      serviceId: field('serviceId'),
      offerIri: field('offerIri'),
      manifestDigest: field('manifestDigest'),
      corpus: field('corpus'),
      projectionDigest: field('projectionDigest'),
      snapshotPublisher: field('snapshotPublisher'),
      snapshotRef: field('snapshotRef'),
    };
  });
}

export async function run(input: CoordinatorInput) {
  const { profile, text, filters, limit } = input;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > profile.maxResultLimit ||
    profile.candidateLimit < limit ||
    profile.channels.length !== 2 ||
    !METHODS.every((method) => profile.channels.filter((c) => c.method === method).length === 1)
  ) {
    throw new Error('INVALID_COORDINATOR_INPUT');
  }
  // Existing tool: fixed approved selector, no dynamic query arguments.
  const discovered = decodeCandidates(
    await invoke_tool('urn:dkg:tool:query', {
      selector: profile.discoverySelector,
    }),
    profile.discoveryQueryIri,
  );
  const candidates = discovered.filter(
    (row) =>
      profile.trustedProviders.includes(row.provider) &&
      row.corpus === profile.corpus &&
      row.projectionDigest === profile.projectionDigest &&
      row.snapshotPublisher === profile.snapshotPublisher &&
      profile.channels.some((c) => c.method === row.method && c.manifestDigest === row.manifestDigest),
  );
  // Snapshot sequence is meaningful only within the approved publisher's validated manifest.
  // The host revalidates these untrusted discovery claims before any paid dispatch.
  const snapshots = [...new Set(candidates.map((c) => c.snapshotRef))]
    .map((ref) => {
      const rows = candidates.filter((c) => c.snapshotRef === ref);
      if (rows.some((c) => c.snapshotSequence !== rows[0].snapshotSequence))
        throw new Error('CONFLICTING_SNAPSHOT');
      return { ref, sequence: rows[0].snapshotSequence, rows };
    })
    .sort((a, b) => b.sequence - a.sequence || compare(a.ref, b.ref));
  const common = snapshots.find((s) => METHODS.every((method) => s.rows.some((c) => c.method === method)));
  // No cross-revision fusion. Prefer lexical-only if no common snapshot is advertised.
  const selected = common ?? snapshots.find((s) => s.rows.some((c) => c.method === 'bm25')) ?? snapshots[0];
  if (!selected) throw new Error('NO_ELIGIBLE_SEARCH_PROVIDER');
  const methods = common
    ? METHODS
    : ([selected.rows.some((c) => c.method === 'bm25') ? 'bm25' : 'vector'] as Method[]);
  const targets = methods.map(
    (method) =>
      selected.rows
        .filter((c) => c.method === method)
        .sort(
          (a, b) =>
            compare(a.provider, b.provider) ||
            compare(a.serviceId, b.serviceId) ||
            compare(a.offerIri, b.offerIri),
        )[0],
  );
  // Exactly one attempt per selected channel in V1. The adapter pins provider and offer;
  // the current service-only router requires an explicit extension to enforce those pins.
  const results = (await pipe(
    targets,
    map(
      async (value) => {
        const target = value as ProviderCandidate;
        const channel = profile.channels.find((c) => c.method === target.method)!;
        const call: MarketplaceSearchCall = {
          profileIri: profile.iri,
          profileDigest: profile.digest,
          target,
          inputs: {
            text,
            filters,
            limit: profile.candidateLimit,
            expectedManifestDigest: target.manifestDigest,
            requiredSnapshotRef: target.snapshotRef,
          },
          maxChargeWei: channel.maxChargeWei,
        };
        const outcome = (await invoke_tool(
          'urn:dkg:tool:marketplace-call',
          call,
        )) as MarketplaceSearchOutcome;
        // Do not catch unknown outcomes or arbitrary host failures as ordinary empty lists.
        return { target, outcome, weight: channel.weight };
      },
      { concurrency: 2 },
    ),
  )) as Array<{
    target: ProviderCandidate;
    outcome: MarketplaceSearchOutcome;
    weight: number;
  }>;
  const reports: ChannelReport[] = [];
  const channels: Array<{ id: string; weight: number; response: SearchResponse }> = [];
  for (const { target, outcome, weight } of results) {
    if (outcome.status === 'succeeded') {
      const response = outcome.response;
      if (
        response.method !== target.method ||
        response.manifestDigest !== target.manifestDigest ||
        response.sourceRevisionManifest !== selected.ref ||
        response.hits.length > profile.candidateLimit
      ) {
        throw new Error('INVALID_MARKETPLACE_RESPONSE');
      }
      channels.push({ id: target.method, weight, response });
      reports.push({ method: target.method, status: 'succeeded', evidence: outcome.evidence });
    } else {
      reports.push({
        method: target.method,
        status: outcome.status,
        code: outcome.code,
        ...(outcome.status === 'failed' ? { evidence: outcome.evidence } : {}),
      });
    }
  }
  for (const method of METHODS)
    if (!reports.some((r) => r.method === method)) {
      reports.push({ method, status: 'unavailable', code: 'NO_COMPATIBLE_PROVIDER' });
    }
  const base = { sourceRevisionManifest: selected.ref, channels: reports, requestedLimit: limit };
  if (!channels.length)
    return { ...base, status: 'failed', code: 'SEARCH_UNAVAILABLE', partial: true, hits: [] };
  const fused = fuse({ channels, k: profile.rrfK, limit: profile.candidateLimit });
  return {
    ...base,
    status: 'succeeded',
    mode: channels.length === 2 ? 'hybrid' : channels[0].response.method,
    partial: channels.length !== 2 || fused.partial,
    // Candidate pool: the authenticated response boundary rechecks offers, groups service
    // replicas, applies the requested limit, and persists final metadata before delivery.
    hits: fused.hits,
  };
}
