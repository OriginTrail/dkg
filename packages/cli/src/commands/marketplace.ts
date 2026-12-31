// SPDX-License-Identifier: Apache-2.0

// ─── dkg marketplace — the marketplace buyer and seller (OT-RFC-27) ──
//
// A command for each route under /api/marketplace: subscriptions, dry runs,
// fundings and top-ups, the standing plan, the buyer wallet's funding,
// accounts, an owner's actions on an account the node owns, the gateway's
// access keys, the reconciliation, the seller's Operate, what selling needs,
// its services, landing and prices, and the node's wallets. Each prints the
// daemon's answer as JSON. Amounts on the command
// line are in TRAC but prices per unit, which are in wei; times are chain
// seconds. Requests with services take a JSON file.

import { readFile } from 'node:fs/promises';
import { Command } from 'commander';
import { ethers } from 'ethers';
import { toErrorMessage } from '@origintrail-official/dkg-core';
import { ApiClient } from '../api-client.js';

type Method = 'GET' | 'POST' | 'PUT' | 'DELETE';

/** Send one request, its body read by `body` (a file, amounts), and print the answer; any failure exits 1. */
async function call(method: Method, path: string, body?: () => unknown): Promise<void> {
  try {
    const payload = body ? await body() : undefined;
    const answer = await (await ApiClient.connect()).marketplace(method, path, payload);
    console.log(JSON.stringify(answer, null, 2));
  } catch (err) {
    const refusal = (err as { responseBody?: { code?: unknown } }).responseBody;
    console.error(typeof refusal?.code === 'string' ? `${refusal.code}: ${toErrorMessage(err)}` : toErrorMessage(err));
    process.exit(1);
  }
}

async function jsonFile(file: string): Promise<unknown> {
  return JSON.parse(await readFile(file, 'utf8'));
}

const id = (value: string) => encodeURIComponent(value);

/** A request with the backend's key from this shell's environment variable `name`, when one is named, as its setup's `backendKey`. */
function withBackendKey(body: unknown, name: string | undefined): unknown {
  if (name === undefined) return body;
  const key = process.env[name];
  if (!key) throw new Error(`${name} is not set`);
  const request = body as { setup?: Record<string, unknown> };
  return { ...request, setup: { ...request.setup, backendKey: key } };
}

/** `on` or `off`, as a command line says it. */
function onOff(value: string, option: string): boolean {
  if (value !== 'on' && value !== 'off') throw new Error(`${option} must be on or off`);
  return value === 'on';
}

const isNumber = (value: string) => value.trim() !== '' && Number.isFinite(Number(value));

/**
 * A number, as a command line says it. What is not one is refused before the command connects: JSON would send it as
 * null, which clears a setting.
 */
function numberOf(value: string, option: string): number {
  if (!isNumber(value)) throw new Error(`${option} must be a number`);
  return Number(value);
}

/** A number, or `none` to clear the setting. */
function numberOrNone(value: string, option: string): number | null {
  if (value === 'none') return null;
  if (!isNumber(value)) throw new Error(`${option} must be a number or none`);
  return Number(value);
}

function limits(opts: { maxCost: string; expiresAt: string }): { maxCostPerEpoch: string; expiresAt: number } {
  return { maxCostPerEpoch: ethers.parseEther(opts.maxCost).toString(), expiresAt: Number(opts.expiresAt) };
}

export function registerMarketplaceCommand(program: Command): void {
  const cmd = program
    .command('marketplace')
    .description('Marketplace: the buyer\'s subscriptions, plan, funding and accounts, and the seller\'s Operate (OT-RFC-27)');

  cmd
    .command('status')
    .description('The running epoch and its times, the chain, whether buying and selling run, the node\'s role, identity and Marketplace graph')
    .action(() => call('GET', '/status'));

  cmd
    .command('settings')
    .description('Change the marketplace settings in the node config; the node applies them when it restarts')
    .option('--buying <state>', 'on or off')
    .option('--selling <state>', 'on or off; selling needs a service')
    .option('--buyer-wallet <address>', 'the operational wallet that pays for subscriptions')
    .option('--trac-usd <usd>', 'USD per TRAC, the rate the catalog shows USD by, or none')
    .action((opts: { buying?: string; selling?: string; buyerWallet?: string; tracUsd?: string }) => call('PUT', '/settings', () => ({
      ...(opts.buying !== undefined ? { buying: onOff(opts.buying, '--buying') } : {}),
      ...(opts.selling !== undefined ? { selling: onOff(opts.selling, '--selling') } : {}),
      ...(opts.buyerWallet !== undefined ? { buyerWallet: opts.buyerWallet } : {}),
      ...(opts.tracUsd !== undefined ? { tracUsd: numberOrNone(opts.tracUsd, '--trac-usd') } : {}),
    })));

  cmd
    .command('subscriptions')
    .description("The buyer's subscriptions and their budgets: this epoch's and the next one's by default")
    .option('--epoch <epoch>', 'current, next or an epoch number')
    .action((opts: { epoch?: string }) => call('GET', `/subscriptions${opts.epoch ? `?epoch=${id(opts.epoch)}` : ''}`));

  cmd
    .command('dry-run <file>')
    .description('The cost of a funding and the refusal it would meet; the file is { epoch, source, services }')
    .action((file: string) => call('POST', '/subscriptions/preview', () => jsonFile(file)));

  cmd
    .command('fund <file>')
    .description('Fund the current or the next epoch; the file is { epoch, source, services }')
    .action((file: string) => call('POST', '/subscriptions', () => jsonFile(file)));

  cmd
    .command('top-up <subscriptionId> <file>')
    .description('Add value or services to a subscription; the file is { services }')
    .option('--dry-run', 'only the cost and the refusal it would meet; nothing is sent')
    .action((subscriptionId: string, file: string, opts: { dryRun?: boolean }) =>
      call('POST', `/subscriptions/${id(subscriptionId)}/top-up${opts.dryRun ? '/preview' : ''}`, () => jsonFile(file)));

  const plan = cmd.command('plan').description('The standing plan, its next renewal and its schedule');
  plan.command('show', { isDefault: true }).description('Show the standing plan').action(() => call('GET', '/plan'));
  plan
    .command('set <file>')
    .description('Save a standing plan from the next epoch on, paying nothing for the running epoch unless --add-now says what; the file is { services, source, renew, renewUntilEpoch }')
    .option('--from <epoch>', 'the first epoch it funds: next by default, or a later epoch number')
    .option('--add-now <file>', "add these services to the running epoch's subscription now, which pays at once; the file is { services }; needs --key")
    .option('--key <idempotencyKey>', 'needed with --add-now: text unique to this addition, which is sent at most once for it; after "not saved", run the same command again with the same key, and use a new key for any other addition')
    .action((file: string, opts: { from?: string; addNow?: string; key?: string }) => {
      // A random key of our own would be a new one on every run: running the command again would pay again.
      if (opts.addNow && opts.key === undefined) {
        console.error('--add-now needs --key: text unique to this addition, so that running the same command again after "not saved" pays nothing twice');
        process.exit(1);
      }
      return call('POST', '/plan/changes', async () => ({
        plan: await jsonFile(file),
        fromEpoch: opts.from ?? 'next',
        ...(opts.addNow ? { addNow: { epoch: 'current', services: ((await jsonFile(opts.addNow)) as { services?: unknown }).services } } : {}),
        // A key given goes as it is, an empty one too: the node refuses a key it cannot take, before anything is paid.
        ...(opts.key !== undefined ? { idempotencyKey: opts.key } : {}),
      }));
    });
  plan
    .command('schedule')
    .description('Every payment the renewal job will make: each epoch, what it costs and from where, which are paid, and when it stops')
    .action(() => call('GET', '/plan/schedule'));

  cmd.command('funding').description('The buyer wallet, its balances and allowance, and the accounts it can use').action(() => call('GET', '/funding'));
  cmd.command('accounts').description('The accounts the node owns or that granted the buyer wallet').action(() => call('GET', '/accounts'));
  cmd.command('contracts').description('What a browser wallet needs to act as an account owner').action(() => call('GET', '/accounts/contracts'));
  cmd
    .command('owner-accounts <owner>')
    .description("The accounts a wallet owns, as this node reads them on chain, each with the grant to the buyer wallet")
    .action((owner: string) => call('GET', `/accounts/of/${id(owner)}`));
  cmd
    .command('wallet-grant <accountId>')
    .description("What the owner's wallet sends to add the buyer wallet to its account, with the buyer wallet's consent; sends nothing")
    .requiredOption('--owner <address>', "the account owner's wallet")
    .requiredOption('--max-cost <trac>', 'the most one subscription may cost, in TRAC')
    .requiredOption('--expires-at <seconds>', 'when the grant ends, in chain seconds; after the running epoch ends')
    .action((accountId: string, opts: { owner: string; maxCost: string; expiresAt: string }) =>
      call('POST', `/accounts/${id(accountId)}/wallet-grant`, () => ({ owner: opts.owner, ...limits(opts) })));

  cmd
    .command('consent <accountId>')
    .description("The buyer wallet's signed consent to a grant, for the account owner's wallet to send")
    .requiredOption('--max-cost <trac>', 'the most one subscription may cost, in TRAC')
    .requiredOption('--expires-at <seconds>', 'when the grant ends, in chain seconds')
    .action((accountId: string, opts: { maxCost: string; expiresAt: string }) => call('POST', `/accounts/${id(accountId)}/buyer-consent`, () => limits(opts)));

  cmd
    .command('spending <accountId> <state>')
    .description('Opt an account the node owns in to service spending (on) or out (off)')
    .action((accountId: string, state: string) => {
      if (state !== 'on' && state !== 'off') {
        console.error('state must be on or off');
        process.exit(1);
      }
      return call('POST', `/accounts/${id(accountId)}/service-spending`, () => ({ enabled: state === 'on' }));
    });

  cmd
    .command('add-buyer <accountId>')
    .description('Add a buyer to an account the node owns: the buyer wallet unless --buyer is given')
    .requiredOption('--max-cost <trac>', 'the most one subscription may cost, in TRAC')
    .requiredOption('--expires-at <seconds>', 'when the grant ends, in chain seconds')
    .option('--buyer <address>', 'another buyer')
    .option('--signature <hex>', "that buyer's consent")
    .action((accountId: string, opts: { maxCost: string; expiresAt: string; buyer?: string; signature?: string }) =>
      call('POST', `/accounts/${id(accountId)}/buyers`, () => ({
        ...limits(opts),
        ...(opts.buyer ? { buyer: opts.buyer } : {}),
        ...(opts.signature ? { buyerSignature: opts.signature } : {}),
      })));

  cmd
    .command('limits <accountId> <buyer>')
    .description("Change a buyer's limit and expiry on an account the node owns")
    .requiredOption('--max-cost <trac>', 'the most one subscription may cost, in TRAC')
    .requiredOption('--expires-at <seconds>', 'when the grant ends, in chain seconds')
    .action((accountId: string, buyer: string, opts: { maxCost: string; expiresAt: string }) =>
      call('POST', `/accounts/${id(accountId)}/buyers/${id(buyer)}/limits`, () => limits(opts)));

  const keys = cmd.command('keys').description("Access keys for the gateway, which the node's agents call it with");
  keys.command('list', { isDefault: true }).description('The access keys, without their secrets').action(() => call('GET', '/keys'));
  keys
    .command('make')
    .description('Make an access key; its secret is shown this once')
    .requiredOption('--label <label>', 'what the key is for')
    .requiredOption('--budget <trac>', 'the most its calls may cost together, in TRAC')
    .option('--service <serviceId...>', 'the services it may call; all by default')
    .option('--rps <n>', 'calls per second', '5')
    .option('--expires-at <seconds>', 'when it stops working')
    .option('--agent <id>', "the node's local agent integration it is for; its secret is shown here, to paste into the agent's settings")
    .option('--renews-with-plan', 'its budget holds for each epoch the plan pays for, not for its lifetime')
    .action((opts: { label: string; budget: string; service?: string[]; rps: string; expiresAt?: string; agent?: string; renewsWithPlan?: boolean }) =>
      call('POST', '/keys', () => ({
        label: opts.label,
        budget: ethers.parseEther(opts.budget).toString(),
        rps: Number(opts.rps),
        ...(opts.service ? { services: opts.service } : {}),
        ...(opts.expiresAt ? { expiresAt: Number(opts.expiresAt) } : {}),
        ...(opts.agent ? { agentId: opts.agent } : {}),
        ...(opts.renewsWithPlan ? { renewsWithPlan: true } : {}),
      })));
  keys
    .command('renew <keyId> <state>')
    .description("Whether a key's budget renews with the plan (on), holding for each epoch, or holds for its lifetime (off)")
    .action((keyId: string, state: string) => {
      if (state !== 'on' && state !== 'off') {
        console.error('state must be on or off');
        process.exit(1);
      }
      return call('PUT', `/keys/${id(keyId)}`, () => ({ renewsWithPlan: state === 'on' }));
    });
  keys
    .command('revoke <keyId>')
    .description('Revoke an access key; it stops working at its next call')
    .action((keyId: string) => call('POST', `/keys/${id(keyId)}/revoke`));

  cmd
    .command('reconciliation')
    .description("The receipts the node holds against those landed and counted, per seller and budget: this epoch's by default")
    .option('--epoch <epoch>', 'current or an epoch number')
    .action((opts: { epoch?: string }) => call('GET', `/reconciliation${opts.epoch ? `?epoch=${id(opts.epoch)}` : ''}`));

  cmd
    .command('statements')
    .description('A statement per epoch the node funded, newest first: what it paid and from where, what landed and counted, held and stayed unused')
    .action(() => call('GET', '/statements'));

  cmd.command('catalog').description("This epoch's services, with their sellers' offers and prices").action(() => call('GET', '/catalog'));
  cmd
    .command('agents')
    .description("What the node's agents may do: buy within the cap and what they spent, and the key their calls are charged to")
    .action(() => call('GET', '/agent'));
  cmd
    .command('service <serviceId>')
    .description('One service, with a row per seller')
    .action((serviceId: string) => call('GET', `/services/${id(serviceId)}`));
  cmd
    .command('storefront <identityId>')
    .description('One seller: its Core Node gate, offers and served value in recent epochs')
    .action((identityId: string) => call('GET', `/sellers/${id(identityId)}`));
  cmd
    .command('activity')
    .description("The calls through the gateway, this epoch's by default, and whether each is held, landed, missed or refused")
    .option('--epoch <epoch>', 'current, next or an epoch number')
    .option('--key <keyId>', "one access key's calls")
    .action((opts: { epoch?: string; key?: string }) => {
      const query = new URLSearchParams({ ...(opts.epoch ? { epoch: opts.epoch } : {}), ...(opts.key ? { key: opts.key } : {}) }).toString();
      return call('GET', `/activity${query ? `?${query}` : ''}`);
    });

  const sell = cmd.command('seller').description("The node's selling: its Core Node gate, offerings, ledger and landing");
  sell
    .command('status', { isDefault: true })
    .description('The gate, the offerings and their prices, the ledger, the next landing and recent batches')
    .action(() => call('GET', '/seller'));
  sell
    .command('earnings')
    .description('How the node is paid as a seller: this epoch as an estimate, its share of the pool and the split, the ended epochs and what selling cost')
    .action(() => call('GET', '/seller/earnings'));
  sell.command('land').description('Land the receipts that are ready, due or not').action(() => call('POST', '/seller/land'));
  sell
    .command('readiness')
    .description('What selling needs, as the node stands now: role, stake, sharding table, graph, wallets, offer cost')
    .action(() => call('GET', '/seller/readiness'));
  sell
    .command('offerings')
    .description('Each service the node sells: listing, backend, prices, other sellers\' prices and this epoch\'s demand')
    .action(() => call('GET', '/seller/offerings'));
  sell
    .command('landing')
    .description("This epoch's receipts by state, the gas for landing, the batches and the landing settings")
    .action(() => call('GET', '/seller/landing'));
  cmd.command('wallets').description("Every wallet of the node with its roles and funds").action(() => call('GET', '/wallets'));
  const actions: Array<[string, string]> = [
    ['pause', 'Stop serving a service; its offer stays listed'],
    ['resume', 'Serve a paused or withdrawn service again'],
    ['withdraw', "Withdraw a service's offer and stop serving it"],
    ['publish', "Publish a service's offer now, instead of at its next retry"],
    ['check', "Check whether a service's backend answers now, spending no tokens"],
  ];
  for (const [action, description] of actions) {
    sell.command(`${action} <serviceId>`).description(description).action((serviceId: string) => call('POST', `/seller/offerings/${id(serviceId)}/${action}`));
  }
  sell
    .command('price <serviceId> <wei>')
    .description("Set a service's price for the next epoch, in wei per unit; this epoch's stays as it is")
    .action((serviceId: string, wei: string) => call('PUT', `/seller/offerings/${id(serviceId)}/price`, () => ({ price: wei })));
  sell
    .command('service-settings <serviceId>')
    .description("Change a service's settings in the node config; the node applies them when it restarts")
    .option('--base-url <url>', "its backend's base URL")
    .option('--tools <state>', 'whether it takes tool calls: on or off')
    .option('--capacity <n>', 'calls taken at once, or none')
    .option('--timeout-ms <ms>', "its backend's time limit")
    .action((serviceId: string, opts: { baseUrl?: string; tools?: string; capacity?: string; timeoutMs?: string }) => call('PUT', `/seller/offerings/${id(serviceId)}`, () => ({
      ...(opts.baseUrl !== undefined ? { baseUrl: opts.baseUrl } : {}),
      ...(opts.tools !== undefined ? { tools: onOff(opts.tools, '--tools') } : {}),
      ...(opts.capacity !== undefined ? { capacity: numberOrNone(opts.capacity, '--capacity') } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: numberOf(opts.timeoutMs, '--timeout-ms') } : {}),
    })));
  sell
    .command('landing-settings')
    .description('Change the landing settings in the node config; the node applies them when it restarts')
    .requiredOption('--interval-minutes <n>', 'a batch lands this often from the epoch start')
    .requiredOption('--near-limit-share <share>', "and sooner once a budget's receipts not landed reach this share of what it has left; 0 turns it off")
    .requiredOption('--stop-serving-seconds <s>', 'new calls stop this long before the epoch ends')
    .action((opts: { intervalMinutes: string; nearLimitShare: string; stopServingSeconds: string }) => call('PUT', '/seller/landing/settings', () => ({
      landingIntervalMinutes: numberOf(opts.intervalMinutes, '--interval-minutes'),
      nearLimitShare: numberOf(opts.nearLimitShare, '--near-limit-share'),
      stopServingSeconds: numberOf(opts.stopServingSeconds, '--stop-serving-seconds'),
    })));
  sell
    .command('test-service <file>')
    .description("Make one call to a model's backend before adding it, from a JSON file of its setup and inputs; nothing is saved")
    .option('--backend-key-env <name>', "an environment variable of this shell holding the backend's key, sent for this call alone")
    .action((file: string, opts: { backendKeyEnv?: string }) => call('POST', '/seller/offerings/test', async () => withBackendKey(await jsonFile(file), opts.backendKeyEnv)));
  sell
    .command('add-service <file>')
    .description('Add a model service from a JSON file with setup and optional fromEpoch (default current epoch). Restart to serve it. Price changes start next epoch.')
    .option('--backend-key-env <name>', "an environment variable of this shell holding the backend's key, which the node keeps in a file only it reads")
    .action((file: string, opts: { backendKeyEnv?: string }) => call('POST', '/seller/offerings', async () => withBackendKey(await jsonFile(file), opts.backendKeyEnv)));

  cmd
    .command('remove-buyer <accountId> <buyer>')
    .description('Remove a buyer from an account the node owns; its funded subscriptions run to their end')
    .action((accountId: string, buyer: string) => call('DELETE', `/accounts/${id(accountId)}/buyers/${id(buyer)}`));
}
