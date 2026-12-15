// SPDX-License-Identifier: Apache-2.0

/**
 * The seller's actions on one of its offerings (OT-RFC-27), as the Operate pages take them:
 *   - pause: new calls are refused, as a service the seller does not serve, and quotes say it is unavailable; its offer
 *     stays listed, and the offer job keeps it as it keeps any other, extended before it ends;
 *   - resume: it serves again, and its offer is listed again at once if it was withdrawn; refused as `OfferExpired`
 *     while a withdrawn offer's asset has expired, which the offer job does not publish again, and left withdrawn;
 *   - withdraw: as pause, and its offer is published once more, marked withdrawn, at once; a restart keeps it so;
 *   - publish: the offer job runs now for the offering, its retry wait dropped, as it would at its next run;
 *   - check: its backend is asked whether it answers, spending no tokens, and what it found is kept as its state.
 * Pausing and withdrawing are kept on disk by the offer job (seller-state.ts), which a node without a Marketplace graph
 * runs none of: it publishes nothing to act on. Each answers the offering as it stands after it, but a check, which
 * answers what it found; the offer job's own run is not waited for. An action kept though the offering cannot be read
 * after it, as when a chain read fails, answers what it set, marked `detailUnavailable`, rather than an error for an
 * action that took effect: the page reads the offerings again.
 */
import { MarketplaceRefusal } from './buyer.js';
import type { Gateway } from './gateway.js';
import type { Seller } from './seller.js';
import { sellerServicesView, type OfferingDetail } from './seller-reads.js';

export type OfferingAction = 'pause' | 'resume' | 'withdraw' | 'publish';

/**
 * An action's answer when the offering cannot be read after it, as when a chain read fails: what the action set, kept
 * and in force, marked `detailUnavailable` so a page tells it from the offering and reads `GET /seller/offerings` again.
 */
export interface OfferingActionKept {
  serviceId: string;
  action: OfferingAction;
  /** Paused or withdrawn by the operator, as the action left it: it serves no new calls. */
  paused: boolean;
  /** Withdrawn by the operator, as the action left it. */
  withdrawn: boolean;
  detailUnavailable: true;
}

/** `POST /seller/offerings/:serviceId/check`: what the check of the backend found, by this host's clock in seconds. */
export interface BackendCheck {
  serviceId: string;
  state: 'up' | 'down';
  checkedAt: number;
  lastAnsweredAt: number | null;
  /** Why it did not answer, in the backend's or the node's words. */
  problem?: string;
}

/** The offering's service id, refused as `ServiceNotFound` when the seller sells none such. */
function offeringOf(seller: Seller, serviceId: string): string {
  const id = serviceId.toLowerCase();
  if (!seller.services.has(id)) throw new MarketplaceRefusal('ServiceNotFound', [id]);
  return id;
}

/**
 * Refused as `OfferExpired`, with the epoch it was stored through, while the offering's published offer is on an asset
 * that expired: a withdrawn offer is extended no more, and the offer job lists none on an expired asset again.
 */
async function stillStored(seller: Seller, id: string): Promise<void> {
  const published = seller.offers?.publishedOf(id);
  if (!published) return;
  const [{ epoch }, { endEpoch }] = await Promise.all([seller.chain.getEpochTimes(), seller.chain.getKnowledgeAssetUpdateContext(BigInt(published.kaId))]);
  if (Number(endEpoch) < epoch) throw new MarketplaceRefusal('OfferExpired', [id, String(endEpoch)]);
}

/**
 * Take an action on an offering, and answer the offering as it stands then, the other sellers' prices from the gateway;
 * or, when the offering cannot be read after the action is kept, what the action set (`OfferingActionKept`).
 */
export async function offeringActionView(
  seller: Seller,
  serviceId: string,
  action: OfferingAction,
  gateway?: Gateway,
): Promise<OfferingDetail | OfferingActionKept> {
  const id = offeringOf(seller, serviceId);
  // The offer job keeps what the operator set of its offerings; a node without one publishes no offers to act on.
  const offers = seller.offers;
  if (!offers) throw new MarketplaceRefusal('NotPublishing', [id]);
  if (action === 'resume' && offers.states.withdrawn(id)) await stillStored(seller, id);
  // Each from the state as it is when its turn comes: a pause at the same time keeps a withdrawal, and the other way round.
  if (action === 'pause') await offers.states.change(id, (state) => ({ ...state, paused: true }));
  if (action === 'withdraw') await offers.states.change(id, (state) => ({ ...state, withdrawn: true }));
  if (action === 'resume') await offers.states.change(id, () => ({}));
  // A withdrawal is published at once, as an offer resumed from one is.
  if (action !== 'pause') offers.publishNow(id);
  // The actions take the node-admin token, so the answer carries the backend's words of its last failure. The action is
  // kept and in force from here: an offering that cannot be read now answers what the action set, not an error. The
  // read's own words are left out, as a chain's may quote its address, key and all.
  try {
    return (await sellerServicesView(seller, gateway, { nodeAdmin: true })).services.find((s) => s.serviceId === id)!;
  } catch {
    return { serviceId: id, action, paused: !offers.states.serves(id), withdrawn: offers.states.withdrawn(id), detailUnavailable: true };
  }
}

/** Check the offering's backend now, and answer what the check found. */
export async function checkBackendView(seller: Seller, serviceId: string): Promise<BackendCheck> {
  const id = offeringOf(seller, serviceId);
  const backend = seller.backends.get(id)!;
  await backend.probe();
  return {
    serviceId: id,
    state: backend.state,
    checkedAt: Math.floor(backend.checkedAt / 1_000),
    lastAnsweredAt: backend.lastAnsweredAt === null ? null : Math.floor(backend.lastAnsweredAt / 1_000),
    ...(backend.problem ? { problem: backend.problem } : {}),
  };
}
