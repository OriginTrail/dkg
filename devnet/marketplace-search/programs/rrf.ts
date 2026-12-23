/** Pure local Program; inputs must already be validated and replica-selected. */
import type { SearchResponse, Hit } from '../contracts.ts';

type Channel = { id: string; weight: number; response: SearchResponse };
type RankedHit = Hit & { contributions: Array<{ channel: string; rank: number; value: number }> };
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function run({ channels, k, limit }: { channels: Channel[]; k: number; limit: number }) {
  if (!Number.isInteger(k) || k < 1 || !Number.isInteger(limit) || limit < 1)
    throw new Error('INVALID_RRF_INPUT');
  if (channels.length === 0) throw new Error('NO_RETRIEVAL_CHANNELS');
  const usedChannels = new Set<string>();
  const snapshot = channels[0].response.sourceRevisionManifest;
  const merged = new Map<string, RankedHit>();
  for (const channel of channels) {
    if (usedChannels.has(channel.id)) throw new Error('DUPLICATE_LOGICAL_CHANNEL');
    usedChannels.add(channel.id);
    if (!Number.isFinite(channel.weight) || channel.weight <= 0) throw new Error('INVALID_CHANNEL_WEIGHT');
    if (channel.response.sourceRevisionManifest !== snapshot) throw new Error('INCOMPATIBLE_CORPUS_REVISION');
    const seen = new Set<string>();
    const ranks = new Set<number>();
    for (const hit of channel.response.hits) {
      if (seen.has(hit.documentKey) || ranks.has(hit.rank) || !Number.isInteger(hit.rank) || hit.rank < 1) {
        throw new Error('INVALID_CHANNEL_RANKS');
      }
      seen.add(hit.documentKey);
      ranks.add(hit.rank);
      const current = merged.get(hit.documentKey);
      if (
        current &&
        (current.sourceRevision !== hit.sourceRevision ||
          current.offerIri !== hit.offerIri ||
          current.serviceId !== hit.serviceId ||
          current.seller !== hit.seller)
      )
        throw new Error('INCONSISTENT_DOCUMENT');
      const row = current ?? { ...hit, score: 0, contributions: [] };
      const value = channel.weight / (k + hit.rank);
      row.score += value;
      row.contributions.push({ channel: channel.id, rank: hit.rank, value });
      merged.set(hit.documentKey, row);
    }
  }
  return {
    partial: channels.some((channel) => channel.response.partial),
    sourceRevisionManifest: snapshot,
    hits: [...merged.values()]
      .sort((a, b) => b.score - a.score || compare(a.documentKey, b.documentKey))
      .slice(0, limit)
      .map((hit, index) => ({ ...hit, rank: index + 1 })),
  };
}
