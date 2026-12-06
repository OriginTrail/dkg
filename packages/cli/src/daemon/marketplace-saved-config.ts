// SPDX-License-Identifier: Apache-2.0

/**
 * The node config's `marketplace` block (OT-RFC-27) as the running node applies it, and as the marketplace's settings
 * routes save it. The node reads the block only when it starts, so the first save keeps the block it started with:
 * what runs until it restarts. Saves take turns; the config is saved whole, as the node's other settings are, and a
 * save that fails leaves it as it was. What the saved block changes is answered beside what runs.
 */
import {
  pendingLandingOf,
  pendingServiceEditOf,
  restartNeeded,
  type LandingSettingsView,
  type ServiceEdit,
} from '@origintrail-official/dkg-marketplace';
import { saveConfig, type DkgConfig } from '../config.js';

/** config => the block the node started with, kept at the first save of its block. */
const started = new WeakMap<object, { marketplace: unknown }>();
/** config => the save in progress, which the next one waits for. */
const saving = new WeakMap<object, Promise<unknown>>();

/** The block the running node applies: the one it started with, before this daemon's first save of it. */
export function runningMarketplaceBlock(config: Pick<DkgConfig, 'marketplace'>): unknown {
  const kept = started.get(config);
  return kept ? kept.marketplace : config.marketplace;
}

/** Whether the saved block differs from the running one: the node applies it once it restarts. */
export function marketplaceRestartNeeded(config: Pick<DkgConfig, 'marketplace'>): boolean {
  return restartNeeded(runningMarketplaceBlock(config), config.marketplace);
}

/**
 * Save the block `change` makes of the block saved now, once the saves before it are done, and return it. A change
 * that throws saves nothing.
 */
export async function saveMarketplaceBlock<T>(config: DkgConfig, change: (saved: unknown) => T, save = saveConfig): Promise<T> {
  const run = async (): Promise<T> => {
    const next = change(config.marketplace);
    if (!started.has(config)) started.set(config, { marketplace: structuredClone(config.marketplace) });
    const before = config.marketplace;
    config.marketplace = next as DkgConfig['marketplace'];
    try {
      await save(config);
    } catch (err) {
      config.marketplace = before;
      throw err;
    }
    return next;
  };
  const turn = (saving.get(config) ?? Promise.resolve()).then(run);
  saving.set(config, turn.catch(() => undefined));
  return turn;
}

/** A running service, with its settings as saved where they differ from those it runs with. */
export function withPendingService<T extends { serviceId: string }>(config: Pick<DkgConfig, 'marketplace'>, service: T): T & { pendingSettings?: ServiceEdit } {
  const pending = pendingServiceEditOf(runningMarketplaceBlock(config), config.marketplace, service.serviceId);
  return pending ? { ...service, pendingSettings: pending } : service;
}

/** The landing page, with the landing settings as saved where they differ from those the seller runs with. */
export function withPendingLanding<T extends { settings: LandingSettingsView }>(
  config: Pick<DkgConfig, 'marketplace'>,
  page: T,
): T & { pendingSettings?: LandingSettingsView } {
  const pending = pendingLandingOf(page.settings, config.marketplace);
  return pending ? { ...page, pendingSettings: pending } : page;
}
