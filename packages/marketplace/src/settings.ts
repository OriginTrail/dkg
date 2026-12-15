// SPDX-License-Identifier: Apache-2.0

/**
 * The marketplace's settings as the Operate and Overview pages change them (OT-RFC-27): buying and selling on or
 * off, the buyer wallet and the reference rate (`PUT /settings`), a service's backend address, tools, calls at once
 * and time limit (`PUT /seller/offerings/:serviceId`), and the landing settings (`PUT /seller/landing/settings`).
 * Each changes the `marketplace` block of the node config, checked as the node checks it when it starts. The node
 * reads that block only when it starts, so a change applies once it restarts: what a block saved since then changes is
 * answered beside what runs (`pendingSettings`), and `restartNeeded` says that it does. Pure functions of the block;
 * the daemon keeps the block the node started with and saves the new one.
 */
import { ethers } from 'ethers';
import { connectorOf } from './connector.js';
import { resolveFx, resolveMarketplaceConfig, resolveSellerConfig, type MarketplaceConfig, type SellerServiceConfig } from './config.js';
import { DEFAULT_LANDING } from './landing.js';
import { serviceIdOf } from './offers.js';
import { MarketplaceRefusal } from './buyer.js';
import { PlanError } from './plan.js';
import { DEFAULT_BACKEND_TIMEOUT_MS, DEFAULT_STOP_SERVING_SECONDS, MAX_BACKEND_TIMEOUT_MS } from './seller.js';
import type { LandingSettingsView } from './seller-reads.js';

/** `PUT /settings`: the marketplace settings in the node config. Only what is named changes. */
export interface SettingsRequest {
  /** Buying: `marketplace.enabled`. */
  buying?: boolean;
  /** `marketplace.seller.enabled`; selling needs a service. */
  selling?: boolean;
  /** `marketplace.buyerWallet`: one of the node's operational wallets. */
  buyerWallet?: string;
  /** USD per TRAC, the catalog's reference rate (`marketplace.fx`); `null` shows no USD. */
  tracUsd?: number | null;
}

/** The settings `PUT /settings` writes, as a node config's block holds them. */
export interface MarketplaceSettings {
  buying: boolean;
  selling: boolean;
  /** The wallet the block names; `null` for the default, the node's primary operational wallet. */
  buyerWallet: string | null;
  tracUsd: number | null;
}

/** `PUT /seller/offerings/:serviceId`: a service's settings in the node config. Only what is named changes. */
export interface ServiceEdit {
  /** Its backend's base URL, as OpenAI clients take it; a llama.cpp backend's stays on loopback. */
  baseUrl?: string;
  tools?: boolean;
  /** Calls taken at once, as its offer states it; `null` states none. */
  capacity?: number | null;
  /** Its backend's time limit, in milliseconds, up to `MAX_BACKEND_TIMEOUT_MS`. */
  timeoutMs?: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The node config's `marketplace` block as an object, a copy of it, to change. */
function blockOf(block: unknown): MarketplaceConfig {
  return isRecord(block) ? structuredClone(block) as MarketplaceConfig : {};
}

/** A body's fields, refused when they are not an object or name a field `allowed` does not hold. */
function fieldsOf(body: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!isRecord(body)) throw new PlanError('the body must be a JSON object');
  const unknown = Object.keys(body).filter((k) => !allowed.includes(k));
  if (unknown.length > 0) throw new PlanError(`${unknown.join(', ')}: not a setting here; it takes ${allowed.join(', ')}`);
  return body;
}

function booleanOf(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new PlanError(`${field} must be true or false`);
  return value;
}

export function parseSettingsRequest(body: unknown): SettingsRequest {
  const b = fieldsOf(body, ['buying', 'selling', 'buyerWallet', 'tracUsd']);
  const r: SettingsRequest = {};
  if (b.buying !== undefined) r.buying = booleanOf(b.buying, 'buying');
  if (b.selling !== undefined) r.selling = booleanOf(b.selling, 'selling');
  if (b.buyerWallet !== undefined) {
    if (typeof b.buyerWallet !== 'string' || !ethers.isAddress(b.buyerWallet)) throw new PlanError('buyerWallet must be an EVM address');
    r.buyerWallet = ethers.getAddress(b.buyerWallet);
  }
  if (b.tracUsd !== undefined) {
    if (b.tracUsd !== null && (typeof b.tracUsd !== 'number' || !Number.isFinite(b.tracUsd) || b.tracUsd <= 0)) {
      throw new PlanError('tracUsd must be a positive number of USD per TRAC, or null for none');
    }
    r.tracUsd = b.tracUsd;
  }
  return r;
}

export function parseServiceEdit(body: unknown): ServiceEdit {
  const b = fieldsOf(body, ['baseUrl', 'tools', 'capacity', 'timeoutMs', 'maxRows', 'maxResultBytes']);
  if (b.maxRows !== undefined || b.maxResultBytes !== undefined) throw new PlanError('maxRows and maxResultBytes are a call service\'s; a model has none');
  const edit: ServiceEdit = {};
  if (b.baseUrl !== undefined) {
    if (typeof b.baseUrl !== 'string' || !URL.canParse(b.baseUrl)) throw new PlanError('baseUrl must be a URL');
    edit.baseUrl = b.baseUrl;
  }
  if (b.tools !== undefined) edit.tools = booleanOf(b.tools, 'tools');
  if (b.capacity !== undefined) {
    if (b.capacity !== null && (!Number.isSafeInteger(b.capacity) || (b.capacity as number) < 1)) throw new PlanError('capacity must be a positive integer, or null for none');
    edit.capacity = b.capacity as number | null;
  }
  if (b.timeoutMs !== undefined) {
    if (!Number.isSafeInteger(b.timeoutMs) || (b.timeoutMs as number) < 1 || (b.timeoutMs as number) > MAX_BACKEND_TIMEOUT_MS) {
      throw new PlanError(`timeoutMs must be a whole number of milliseconds, from 1 to ${MAX_BACKEND_TIMEOUT_MS}`);
    }
    edit.timeoutMs = b.timeoutMs as number;
  }
  return edit;
}

/** All three, as the node's config check takes them. */
export function parseLandingSettings(body: unknown): LandingSettingsView {
  const b = fieldsOf(body, ['landingIntervalMinutes', 'nearLimitShare', 'stopServingSeconds']);
  if (!Number.isSafeInteger(b.landingIntervalMinutes) || (b.landingIntervalMinutes as number) < 1) {
    throw new PlanError('landingIntervalMinutes must be a whole number of at least 1');
  }
  if (typeof b.nearLimitShare !== 'number' || !(b.nearLimitShare >= 0 && b.nearLimitShare <= 1)) throw new PlanError('nearLimitShare must be a share from 0 to 1');
  if (!Number.isSafeInteger(b.stopServingSeconds) || (b.stopServingSeconds as number) < 0) {
    throw new PlanError('stopServingSeconds must be a whole number of seconds');
  }
  return { landingIntervalMinutes: b.landingIntervalMinutes as number, nearLimitShare: b.nearLimitShare, stopServingSeconds: b.stopServingSeconds as number };
}

/** `block` with the settings `r` names; a rate set now is the operator's, as of `now` in seconds. */
export function withSettings(block: unknown, r: SettingsRequest, now: number): MarketplaceConfig {
  const next = blockOf(block);
  if (r.buying !== undefined) next.enabled = r.buying;
  if (r.selling !== undefined) next.seller = { ...next.seller, enabled: r.selling };
  if (r.buyerWallet !== undefined) next.buyerWallet = r.buyerWallet;
  if (r.tracUsd === null) delete next.fx;
  else if (r.tracUsd !== undefined) next.fx = { tracUsd: r.tracUsd, source: 'operator', asOf: now };
  return next;
}

/** The index in `block`'s services of the one whose model `serviceId` names; refused as `ServiceNotFound` without one. */
function serviceIndexOf(block: MarketplaceConfig, serviceId: string): number {
  const services = block.seller?.services;
  const at = Array.isArray(services) ? services.findIndex((s) => typeof s?.model === 'string' && serviceIdOf(s.model) === serviceId.toLowerCase()) : -1;
  if (at < 0) throw new MarketplaceRefusal('ServiceNotFound', [serviceId]);
  return at;
}

/** `block` with the service `serviceId` changed as `edit` names. */
export function withServiceEdit(block: unknown, serviceId: string, edit: ServiceEdit): MarketplaceConfig {
  const next = blockOf(block);
  const at = serviceIndexOf(next, serviceId);
  const services = next.seller!.services!;
  const s: SellerServiceConfig = { ...services[at]!, backend: { ...services[at]!.backend } };
  if (edit.baseUrl !== undefined) s.backend.baseUrl = edit.baseUrl;
  if (edit.timeoutMs !== undefined) s.backend.timeoutMs = edit.timeoutMs;
  if (edit.tools !== undefined) s.tools = edit.tools;
  if (edit.capacity === null) delete s.capacity;
  else if (edit.capacity !== undefined) s.capacity = edit.capacity;
  services[at] = s;
  return next;
}

/** `block` with the landing settings `s`. */
export function withLandingSettings(block: unknown, s: LandingSettingsView): MarketplaceConfig {
  const next = blockOf(block);
  next.seller = {
    ...next.seller,
    stopServingSeconds: s.stopServingSeconds,
    landing: { ...next.seller?.landing, landingIntervalMinutes: s.landingIntervalMinutes, nearLimitShare: s.nearLimitShare },
  };
  return next;
}

/**
 * Check a block as the node checks it when it starts, refused as `InvalidRequest` with the check's own words: the
 * buyer's settings while buying is on or the block names a buyer wallet, the reference rate, and while selling is on,
 * every service, its backend and its time limit, and the landing settings.
 */
export function checkMarketplaceSettings(block: MarketplaceConfig, operationalWallets: readonly string[]): void {
  try {
    if (block.enabled === true || block.buyerWallet !== undefined) resolveMarketplaceConfig(block, operationalWallets);
    resolveFx(block);
    for (const s of resolveSellerConfig(block)?.services ?? []) {
      const timeoutMs = s.backend.timeoutMs ?? DEFAULT_BACKEND_TIMEOUT_MS;
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_BACKEND_TIMEOUT_MS) {
        throw new Error(`${s.model}: backend.timeoutMs must be a whole number of milliseconds, from 1 to ${MAX_BACKEND_TIMEOUT_MS}`);
      }
      connectorOf({ ...s.backend, timeoutMs });
    }
  } catch (err) {
    throw new PlanError(err instanceof Error ? err.message : String(err));
  }
}

/** The settings `PUT /settings` writes, as `block` holds them. */
export function settingsOf(block: unknown): MarketplaceSettings {
  const b = blockOf(block);
  return {
    buying: b.enabled === true,
    selling: b.seller?.enabled === true,
    buyerWallet: typeof b.buyerWallet === 'string' ? b.buyerWallet : null,
    tracUsd: typeof b.fx?.tracUsd === 'number' ? b.fx.tracUsd : null,
  };
}

/** Whether two JSON values are alike, whatever the order of their keys. */
function sameJson(a: unknown, b: unknown): boolean {
  const canonical = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(canonical);
    if (!isRecord(v)) return v;
    return Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, canonical(v[k])]));
  };
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

/** Whether the saved block differs from the running one at all: the node applies it once it restarts. */
export function restartNeeded(running: unknown, saved: unknown): boolean {
  return !sameJson(isRecord(running) ? running : {}, isRecord(saved) ? saved : {});
}

/** The settings as saved, when they differ from those the node runs with; `undefined` when they do not. */
export function pendingSettingsOf(running: unknown, saved: unknown): MarketplaceSettings | undefined {
  const pending = settingsOf(saved);
  return sameJson(settingsOf(running), pending) ? undefined : pending;
}

/** A service's settings an edit changes, as a block holds them, with their defaults. */
interface ServiceSettings {
  baseUrl: string;
  tools: boolean;
  capacity: number | null;
  timeoutMs: number;
}

/** A service's settings as a block holds them; `undefined` when the block has no such service. */
function serviceSettingsOf(block: unknown, serviceId: string): ServiceSettings | undefined {
  const b = blockOf(block);
  let at: number;
  try {
    at = serviceIndexOf(b, serviceId);
  } catch {
    return undefined;
  }
  const s = b.seller!.services![at]!;
  return {
    baseUrl: s.backend?.baseUrl,
    tools: s.tools ?? s.backend?.kind === 'openai',
    capacity: s.capacity ?? null,
    timeoutMs: s.backend?.timeoutMs ?? DEFAULT_BACKEND_TIMEOUT_MS,
  };
}

/** What the saved block changes of a running service: each setting that differs, as saved; `undefined` for none. */
export function pendingServiceEditOf(running: unknown, saved: unknown, serviceId: string): ServiceEdit | undefined {
  const before = serviceSettingsOf(running, serviceId);
  const after = serviceSettingsOf(saved, serviceId);
  if (!before || !after) return undefined;
  const edit: ServiceEdit = {};
  for (const k of ['baseUrl', 'tools', 'capacity', 'timeoutMs'] as const) if (before[k] !== after[k]) Object.assign(edit, { [k]: after[k] });
  return Object.keys(edit).length > 0 ? edit : undefined;
}

/** The landing settings a block holds, with their defaults. */
export function landingSettingsOf(block: unknown): LandingSettingsView {
  const seller = blockOf(block).seller;
  return {
    landingIntervalMinutes: seller?.landing?.landingIntervalMinutes ?? DEFAULT_LANDING.landingIntervalMinutes,
    nearLimitShare: seller?.landing?.nearLimitShare ?? DEFAULT_LANDING.nearLimitShare,
    stopServingSeconds: seller?.stopServingSeconds ?? DEFAULT_STOP_SERVING_SECONDS,
  };
}

/** The landing settings as saved, when they differ from those the seller runs with; `undefined` when they do not. */
export function pendingLandingOf(running: LandingSettingsView, saved: unknown): LandingSettingsView | undefined {
  const pending = landingSettingsOf(saved);
  return sameJson(running, pending) ? undefined : pending;
}
