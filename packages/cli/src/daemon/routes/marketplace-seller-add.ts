// SPDX-License-Identifier: Apache-2.0
//
// Adding a service the seller sells (OT-RFC-27), under /api/marketplace: one
// test call to a model's backend (POST /seller/offerings/test), and the model
// saved to the node config (POST /seller/offerings), listed from an epoch
// after the running one. A model alone, for now. Both take the node-admin
// token and answer while selling is off, since the first service starts
// selling; adding needs a chain with the marketplace contracts, as selling
// does. The node reads its config when it starts, so it serves a saved
// service, and publishes its offer, once it restarts; until then the service
// is listed as waiting for that, and the answer says `restartNeeded`. A pasted
// key goes to a new file for each addition, which only the node's user reads
// and the config names; no answer returns it, and a test call's is kept
// nowhere. `packages/marketplace` checks and builds each (service-setup.ts).

import type { IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  PlanError,
  checkMarketplaceSettings,
  parseAddService,
  parseTestCall,
  serviceEntryOf,
  serviceIdOf,
  testServiceCall,
  waitingServiceView,
  withAddedService,
  writeDurably,
} from '@origintrail-official/dkg-marketplace';
import { dkgDir, type DkgConfig } from '../../config.js';
import { readBody, SMALL_BODY_BYTES } from '../http-utils.js';
import { marketplaceRestartNeeded, saveConfigAtomically, saveMarketplaceBlock } from '../marketplace-saved-config.js';
import type { RequestContext } from './context.js';
import { SellerRouteRefusal, adminOnly, answerSellerRoute } from './marketplace-seller-reads.js';

const PREFIX = '/api/marketplace';

async function bodyOf(req: IncomingMessage): Promise<unknown> {
  try {
    return JSON.parse((await readBody(req, SMALL_BODY_BYTES)) || '{}');
  } catch {
    throw new PlanError('the body must be a JSON object');
  }
}

/**
 * Where a pasted backend key is kept: beside the seller's files, in a folder and a file only the node's user reads, a
 * new file for each addition. A service the node runs reads its key from its file at each call, and its model can be
 * added again once its entry has left the saved config (by hand, say), so an addition never writes over a key file,
 * nor removes one it did not make.
 */
function keyFileOf(serviceId: string): string {
  return join(dkgDir(), 'marketplace', 'backend-keys', `${serviceId}-${randomUUID()}.key`);
}

/** POST /seller/offerings/test: one call to the backend, as a buyer's would go; nothing is charged, listed or saved. */
async function testCall(ctx: RequestContext) {
  const { setup, prompt } = parseTestCall(await bodyOf(ctx.req));
  return testServiceCall(setup, prompt);
}

/** POST /seller/offerings: the service saved to the node config, as it will be once the node restarts. */
async function addService(ctx: RequestContext) {
  if (ctx.config.nodeRole !== 'core') throw new SellerRouteRefusal(409, 'NotCoreNode', 'Only a Core node sells services');
  const chain = ctx.agent.marketplaceChain();
  if (!chain) throw new SellerRouteRefusal(503, 'MarketplaceOff', 'The node has no chain with the marketplace');
  // A chain whose Hub names no marketplace contracts is refused as `MarketplaceOff` before anything is kept: the node
  // would not start selling on it once it restarts.
  await chain.getMarketplaceContracts();
  const { epoch } = await chain.getEpochTimes();
  const { setup, fromEpoch } = parseAddService(await bodyOf(ctx.req), epoch);
  const keyFile = setup.backendKey === undefined ? undefined : keyFileOf(serviceIdOf(setup.config.model));
  const entry = serviceEntryOf(setup, fromEpoch, keyFile);
  const wallets = ctx.opWallets.wallets.map((w) => w.address);
  await saveMarketplaceBlock(ctx.config, (saved) => {
    const next = withAddedService(saved, entry);
    // Checked as a service the node sells, whether selling is on yet or not.
    checkMarketplaceSettings({ ...next, seller: { ...next.seller, enabled: true } }, wallets);
    return next;
  }, async (config: DkgConfig) => {
    // The key is kept, in the file this addition makes, before the config that names it, and that file goes again when
    // the config is not saved.
    if (keyFile !== undefined) {
      await mkdir(dirname(keyFile), { recursive: true, mode: 0o700 });
      await writeDurably(keyFile, `${setup.backendKey}\n`);
    }
    try {
      await saveConfigAtomically(config);
    } catch (err) {
      if (keyFile !== undefined) await rm(keyFile, { force: true });
      throw err;
    }
  });
  return { ...waitingServiceView(entry, Math.floor(Date.now() / 1_000)), restartNeeded: marketplaceRestartNeeded(ctx.config) };
}

/** Answer the request when it is a test call or a service to add: `true` once answered, `false` for any other request. */
export async function handleMarketplaceSellerAdd(ctx: RequestContext): Promise<boolean> {
  if (ctx.req.method !== 'POST') return false;
  const route = ctx.path.slice(PREFIX.length);
  const add = route === '/seller/offerings' ? addService : route === '/seller/offerings/test' ? testCall : undefined;
  if (!add) return false;
  await answerSellerRoute(ctx.res, async () => {
    adminOnly(ctx, 'test or add a service');
    return add(ctx);
  });
  return true;
}
