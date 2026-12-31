// SPDX-License-Identifier: Apache-2.0

/**
 * The node config's `marketplace` block (OT-RFC-27) as the running node applies it, and as the marketplace's settings
 * routes save it. The node reads the block only when it starts, so the first save keeps the block it started with:
 * what runs until it restarts. Saves take turns with each other and with every other save of the node config
 * (`inConfigSaveTurn`), so none writes an older copy over a change another made. A save starts from the config as its
 * file holds it then, its block included, so a setting another process saved (`dkg subscribe --save`, say), or an edit
 * made to the file by hand, since the node started is kept; with no config file (one removed while the node runs,
 * say), it starts from the config the node runs with, so none of the node's settings is lost. The config is written
 * through a file beside it that replaces it once written, with the old file's owner, group and permissions, so a save
 * that fails, partway or not, leaves it as it was (`replaceConfigFile` says when it is written in place instead). What
 * the saved block changes is answered beside what runs.
 */
import { mkdir, readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import {
  pendingLandingOf,
  pendingServiceEditOf,
  restartNeeded,
  type LandingSettingsView,
  type ServiceEdit,
} from '@origintrail-official/dkg-marketplace';
import { DkgHomeFiles, type DkgConfig } from '../config.js';
import { configFileSources, parseConfigText } from '../config-file-source.js';
import { inConfigSaveTurn, replaceConfigFile, type ConfigFileIo } from '../config-saves.js';

/** config => the block the node started with, kept at the first save of its block. */
const started = new WeakMap<object, { marketplace: unknown }>();

/**
 * Save the whole config, as `saveConfig` writes it, through `replaceConfigFile`, so a write that fails partway, on a
 * full disk say, leaves the saved config whole, unless it has to be written in place. A config.json it makes is the
 * owner's alone (0600) when there is no config file to take permissions from. It takes no turn of its own: call it in
 * one (`inConfigSaveTurn`), as `saveMarketplaceBlock` calls its save.
 */
export async function saveConfigAtomically(config: DkgConfig, io?: ConfigFileIo): Promise<void> {
  const files = new DkgHomeFiles();
  await mkdir(files.home, { recursive: true });
  const data = `${JSON.stringify(config, null, 2)}\n`;
  await replaceConfigFile(files.configPath, data, { beside: [files.configYamlPath], newMode: 0o600, io });
}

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
 * Save the block `change` makes of the block saved now, in its turn among all saves of the config (`inConfigSaveTurn`),
 * and return it. The block saved now, and the rest of the config, are the ones the config file holds when the turn
 * comes (`savedConfigFile`), which a separate command or an edit by hand may have changed since the node read it; with
 * no config file, both are the daemon's own, the config the node runs with, so the save writes the node's settings
 * back rather than leave them to the defaults. `save` is given that config with the new block. The block the node
 * started with is kept apart, as what runs. The change, its save and keeping the block are one turn, so no other save
 * keeps a block that was not saved. A change that throws, or a save that fails, saves nothing.
 */
export async function saveMarketplaceBlock<T>(config: DkgConfig, change: (saved: unknown) => T, save = saveConfigAtomically): Promise<T> {
  return inConfigSaveTurn(async () => {
    const base: Partial<DkgConfig> = (await savedConfigFile(new DkgHomeFiles().home)) ?? config;
    const next = change(base.marketplace);
    if (!started.has(config)) started.set(config, { marketplace: structuredClone(config.marketplace) });
    await save({ ...base, marketplace: next as DkgConfig['marketplace'] } as DkgConfig);
    config.marketplace = next as DkgConfig['marketplace'];
    return next;
  });
}

/**
 * The config as its file holds it now, as the node reads it (config.json, then config.yaml), or `undefined` when there
 * is neither; an empty file holds an empty config. A file that cannot be read or does not hold a config is an error,
 * so no save writes over it; the error names the file alone, as a parser's words may quote what it holds, keys and all.
 */
async function savedConfigFile(home: string): Promise<Partial<DkgConfig> | undefined> {
  for (const source of configFileSources(home)) {
    let held: unknown;
    try {
      held = parseConfigText(source, await readFile(source.path, 'utf8'));
    } catch (err) {
      if ((err as { code?: unknown }).code === 'ENOENT') continue;
      throw new Error(`The node's ${basename(source.path)} cannot be read, so nothing is saved`);
    }
    if (held === undefined || held === null) return {};
    if (typeof held !== 'object' || Array.isArray(held)) throw new Error(`The node's ${basename(source.path)} does not hold a config, so nothing is saved`);
    return held as Partial<DkgConfig>;
  }
  return undefined;
}

/**
 * A running service, with its settings as saved where they differ from those it runs with. A backend's address may
 * carry a key in its user, path or query, so a caller without the node-admin token (`admin` false) is told its
 * origin alone, as the running backend is shown by its host alone.
 */
export function withPendingService<T extends { serviceId: string }>(
  config: Pick<DkgConfig, 'marketplace'>,
  service: T,
  admin: boolean,
): T & { pendingSettings?: ServiceEdit } {
  const saved = pendingServiceEditOf(runningMarketplaceBlock(config), config.marketplace, service.serviceId);
  const pending = saved && !admin ? withOriginOnly(saved) : saved;
  return pending ? { ...service, pendingSettings: pending } : service;
}

/** An edit with its backend's address cut to the address's origin; an address with none, such as a `data:` one, is left out. */
function withOriginOnly(edit: ServiceEdit): ServiceEdit | undefined {
  if (edit.baseUrl === undefined) return edit;
  const { baseUrl, ...others } = edit;
  const origin = URL.canParse(baseUrl) ? new URL(baseUrl).origin : 'null';
  const shown: ServiceEdit = origin === 'null' ? others : { ...others, baseUrl: origin };
  return Object.keys(shown).length > 0 ? shown : undefined;
}

/** The landing page, with the landing settings as saved where they differ from those the seller runs with. */
export function withPendingLanding<T extends { settings: LandingSettingsView }>(
  config: Pick<DkgConfig, 'marketplace'>,
  page: T,
): T & { pendingSettings?: LandingSettingsView } {
  const pending = pendingLandingOf(page.settings, config.marketplace);
  return pending ? { ...page, pendingSettings: pending } : page;
}
