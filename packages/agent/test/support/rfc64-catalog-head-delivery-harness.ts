// SPDX-License-Identifier: Apache-2.0
/** Head delivery through the production transport with a scripted peer. */
import type { SendOptions } from '@origintrail-official/dkg-core';
import { onTestFinished, vi } from 'vitest';

import { noteRfc64CatalogPolicyUndecidedV1 } from '../../src/rfc64/catalog-policy-decision-probe-v1.js';
import { outboundTransport, scriptedRouter } from './rfc64-outbound-catalog-transport.js';
import {
  Rfc64CatalogHeadDeliveryV1,
  type Rfc64CatalogHeadDeliveryOptionsV1,
  type Rfc64CatalogHeadDeliveryOutcomeV1,
} from '../../src/rfc64/public-catalog-head-delivery-v1.js';
import {
  parseRfc64PublicCatalogHeadAnnouncementV1,
  type Rfc64PublicCatalogHeadAnnouncementV1,
} from '../../src/rfc64/public-catalog-transport-v1.js';

export const BUDGET_MS = 10_000;
export const AUTHOR = `0x${'a1'.repeat(20)}`;
export const POLICY_DIGEST = `0x${'2e'.repeat(32)}`;

export function head(
  version: string,
  authorAddress = AUTHOR,
  policyDigest = POLICY_DIGEST,
): Rfc64PublicCatalogHeadAnnouncementV1 {
  return {
    kind: 'rfc64-author-catalog-head-availability-v1',
    networkId: 'otp:20430',
    contextGraphId: '0x1111111111111111111111111111111111111111/head-delivery',
    subGraphName: null,
    authorAddress,
    catalogEra: '0',
    catalogVersion: version,
    policyDigest,
    catalogHeadObjectDigest: `0x${'aa'.repeat(32)}`,
    signatureVariantDigest: `0x${'bb'.repeat(32)}`,
  } as Rfc64PublicCatalogHeadAnnouncementV1;
}

export function author(index: number): string {
  return `0x${(index + 1).toString(16).padStart(40, '0')}`;
}

export function peers(count: number, prefix = 'peer'): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}-${String(index).padStart(2, '0')}`);
}

/**
 * What a peer does with an announcement. `lapse` acknowledges it, and this node's policy stops
 * authorizing the peer while the send is under way.
 */
export type PeerBehaviour = 'ack' | 'stall' | 'remote-denial' | 'unreachable' | 'lapse';

export interface RecordedSend {
  readonly peerId: string;
  readonly version: string;
  readonly author: string;
  readonly options: SendOptions;
  /** `Date.now()` when the send started. */
  readonly at: number;
}

/**
 * send.mock.calls records every attempt. sends records only wire dispatches.
 * refused and undecidable distinguish a negative policy decision from an unavailable one.
 */
export function harness(
  overrides: Partial<Omit<Rfc64CatalogHeadDeliveryOptionsV1, 'send'>> & {
    readonly onWire?: Rfc64CatalogHeadDeliveryOptionsV1['send'];
    readonly ackDelayMs?: number;
    readonly policyCheck?: (peer: string) => Promise<void> | undefined;
  } = {},
) {
  const { ackDelayMs = 0, policyCheck, onWire, ...options } = overrides;
  const sends: RecordedSend[] = [];
  const outcomes: Rfc64CatalogHeadDeliveryOutcomeV1[] = [];
  const behaviour = new Map<string, PeerBehaviour>();
  const refused = new Set<string>();
  const undecidable = new Set<string>();
  /** Every peer the policy was asked about without a send, in order. */
  const decisions: string[] = [];
  const inFlightByAuthor = new Map<string, number>();
  const mostInFlightByAuthor = new Map<string, number>();
  const authorizes = (peerId: string): boolean => {
    if (undecidable.has(peerId)) noteRfc64CatalogPolicyUndecidedV1();
    return !undecidable.has(peerId) && !refused.has(peerId);
  };
  const isPeerAuthorized: Rfc64CatalogHeadDeliveryOptionsV1['isPeerAuthorized'] = async (peerId) => {
    decisions.push(peerId);
    return authorizes(peerId);
  };
  const exchange = async (
    peerId: string,
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    sendOptions: SendOptions,
  ): Promise<'ack' | 'denied'> => {
    // The wire adapter rejects an already-aborted request before dispatch.
    sendOptions.signal?.throwIfAborted();
    sends.push({
      peerId,
      version: announcement.catalogVersion,
      author: announcement.authorAddress,
      options: sendOptions,
      at: Date.now(),
    });
    const key = announcement.authorAddress;
    const inFlight = (inFlightByAuthor.get(key) ?? 0) + 1;
    inFlightByAuthor.set(key, inFlight);
    mostInFlightByAuthor.set(key, Math.max(mostInFlightByAuthor.get(key) ?? 0, inFlight));
    try {
      if (onWire) await onWire(peerId, announcement, sendOptions);
      switch (behaviour.get(peerId) ?? 'ack') {
        case 'remote-denial':
          return 'denied';
        case 'unreachable':
          throw new Error('all multiaddr dials failed');
        case 'stall':
          return await new Promise<never>((_resolve, reject) => {
            const signal = sendOptions.signal!;
            const onAbort = (): void => reject(signal.reason);
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) onAbort();
          });
        case 'lapse':
          refused.add(peerId);
          return 'ack';
        default:
          if (ackDelayMs > 0) await new Promise((resolve) => { setTimeout(resolve, ackDelayMs); });
          return 'ack';
      }
    } finally {
      inFlightByAuthor.set(key, (inFlightByAuthor.get(key) ?? 1) - 1);
    }
  };
  const router = scriptedRouter(async (peer, _protocol, message, sendOptions) => {
    if (!sendOptions || typeof sendOptions === 'number') throw new Error('expected catalog send options');
    const reply = await exchange(peer, parseRfc64PublicCatalogHeadAnnouncementV1(message), sendOptions);
    return Uint8Array.of(reply === 'ack' ? 1 : 0);
  });
  const transport = outboundTransport([], router, async ({ remotePeerId, policyDigest }) => {
    const check = policyCheck?.(remotePeerId);
    if (check) await check;
    return authorizes(remotePeerId) ? { accessPolicy: 0, policyDigest } : null;
  });
  onTestFinished(() => transport.stop());
  const send = vi.fn(transport.announceCatalogHead.bind(transport));
  const delivery = new Rfc64CatalogHeadDeliveryV1({
    send,
    isPeerAuthorized,
    assertDeliverable: () => undefined,
    fanoutBudgetMs: BUDGET_MS,
    onDelivered: (outcome) => { outcomes.push(outcome); },
    now: () => Date.now(),
    ...options,
  });
  return {
    delivery,
    sends,
    outcomes,
    behaviour,
    refused,
    undecidable,
    send,
    decisions,
    mostInFlightByAuthor,
  };
}

/** Run every microtask and timer that is due now, without moving the clock. */
export async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}
