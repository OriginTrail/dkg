import { HardhatRuntimeEnvironment } from 'hardhat/types';

import { hubNames, recordedHub } from './recorded-hub';

// The marketplace storages a deploy run would start over (OT-RFC-27), and
// whether it may: a run that registers a new `QueryInferenceStorage`,
// `ServiceSubscriptionsStorage` or `ServiceSpendingStorage` in place of the one
// the Hub names starts that one's state over. Step 000 finds the storages its
// deployments would replace (`deployResets`), step 998 those its Hub transaction
// registers (`hubResets`), and both decide the same way
// (`decideStateResets`): refused on a mainnet network; for a
// `ServiceSpendingStorage`, refused while it holds base spends, read from its
// spend history (`readSpendHistory`), or while its effective cap is above 0,
// the write barrier; and refused unless `STATE_RESET_VARIABLE` names the
// network. Step 000 keeps the last block it read the spend history to
// (`Helpers.spendCheckpoints`), and step 998 reads on from the next one. The
// decision is a structured result, and the message is worded from it at the
// end (`resetRefusalMessage`).

/**
 * The marketplace storages whose state no deploy carries over, each with what a
 * run that registers a new one in place of the one the Hub names discards: a
 * new one starts empty, at its own address, and keeping that state takes a
 * migration, which no deploy step runs. Such a run is refused on a mainnet
 * network, and elsewhere unless `STATE_RESET_VARIABLE` names the network
 * (`requireServiceSpendingBuilds`, `requireStateResetsBeforeHub`).
 */
export const MARKETPLACE_STORAGE_STATE: Readonly<Record<string, string>> = {
  QueryInferenceStorage:
    'the money of the query/inference pool that no claim has paid yet, which stays in the vault unpaid while every ' +
    'node-epoch not split yet is split without its share of the pool, the receipt counts, and the requests signed ' +
    'for its address, which do not verify against another',
  ServiceSubscriptionsStorage:
    "every account's opt-in, every grant and every subscription with its budgets, so buyers lose the " +
    'subscriptions they paid for',
  ServiceSpendingStorage:
    'the base spends of accounts scheduled in full, so a run starts it over only while it holds none and its ' +
    'effective cap is 0',
};

/**
 * The variable that lets a run on a network that is not a mainnet one start the
 * state of the marketplace storages the Hub names over: it must hold the
 * network's Hardhat name (`DKG_MARKETPLACE_STATE_RESET=base_sepolia_v10`). Set
 * to another name, or on a mainnet network, it allows nothing.
 */
export const STATE_RESET_VARIABLE = 'DKG_MARKETPLACE_STATE_RESET';

/** `items` as a list in a sentence: `a`, `a and b`, `a, b and c`. */
function listed(items: string[]): string {
  return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** What the storages of `names` hold that a new one in their place would not, for a message. */
function stateOf(names: string[]): string {
  return names.map((name) => `${name}: ${MARKETPLACE_STORAGE_STATE[name]}`).join('; ');
}

/**
 * What a refusal to keep the storages of `names` says to do instead. On a
 * mainnet network only a migration that keeps their state replaces them, so
 * `mainnetEnd` follows. Elsewhere a run may also start their state over, with
 * each recorded to redeploy (`deployed: false`) and `STATE_RESET_VARIABLE`
 * naming the network, which discards what `MARKETPLACE_STORAGE_STATE` lists.
 */
export function replacementAdvice(hre: HardhatRuntimeEnvironment, names: string[], mainnetEnd: string): string {
  const many = names.length > 1;
  const migration =
    `Replacing ${many ? 'them' : 'it'} takes a migration that keeps ${many ? 'their' : 'its'} state, which this ` +
    'deploy does not do';
  if (hre.network.config.environment === 'mainnet') return `${migration}, so ${mainnetEnd}`;
  return (
    `${migration}. On a network that is not a mainnet one a run may start ${many ? 'their' : 'its'} state over ` +
    `instead, with ${listed(names.map((name) => `contracts.${name}.deployed`))} set to false in ` +
    `deployments/${hre.network.name}_contracts.json and ${STATE_RESET_VARIABLE}=${hre.network.name}: it registers ` +
    `${many ? 'new, empty ones' : 'a new, empty one'} in ${many ? 'their' : 'its'} place, which discards what ` +
    `${many ? 'each holds' : 'it holds'} (${stateOf(names)}).`
  );
}

/** Why a `ServiceSpendingStorage` that holds base spends is kept. */
export const KEEPS_SPENDS =
  'A ServiceSpendingStorage is never replaced while it holds base spends: a new one starts empty, so every epoch ' +
  'those spends came from would pay them twice, from the publishing pool and from the query/inference pool.';

/** The base spends a `ServiceSpendingStorage` recorded between two blocks, both read. */
export type SpendHistory = {
  fromBlock: number;
  toBlock: number;
  /** How many spends it recorded. */
  spends: number;
  /** The epochs those spends moved an amount out of, ascending. */
  epochs: number[];
};

/** How many blocks the first query of a spend history read spans (`readSpendHistory`). */
export const SPEND_HISTORY_PAGE_BLOCKS = 10_000;

/** The most blocks one query of a spend history read spans, however many a provider serves. */
export const SPEND_HISTORY_MAX_PAGE_BLOCKS = 1_000_000;

/**
 * The spend history of the `ServiceSpendingStorage` at `address`, from
 * `fromBlock` to the latest block: its `BaseServiceSpendRecorded` events. It
 * emits one for each base spend it records, with the amount it moves out of
 * each epoch's publishing pool, and nothing else changes `epochServiceSpend`:
 * a storage with no such event holds no base spends, whatever epoch a spend
 * reaches and however long the lock of the account that made it. Read in pages:
 * the first spans `SPEND_HISTORY_PAGE_BLOCKS` blocks, and each page a provider
 * serves doubles the next, up to `SPEND_HISTORY_MAX_PAGE_BLOCKS`. A page it
 * refuses is halved and read again, down to one block, and no later page
 * spans more, so a provider that caps how many blocks or logs one query spans
 * is read in pages it serves.
 */
export async function readSpendHistory(
  hre: HardhatRuntimeEnvironment,
  address: string,
  fromBlock: number,
): Promise<SpendHistory> {
  const storage = await hre.ethers.getContractAt('ServiceSpendingStorage', address);
  const toBlock = await hre.ethers.provider.getBlockNumber();
  const filter = storage.filters.BaseServiceSpendRecorded();
  const epochs = new Set<number>();
  let spends = 0;
  let page = SPEND_HISTORY_PAGE_BLOCKS;
  let ceiling = SPEND_HISTORY_MAX_PAGE_BLOCKS;
  for (let first = fromBlock; first <= toBlock; ) {
    const last = Math.min(first + page - 1, toBlock);
    let events;
    try {
      events = await storage.queryFilter(filter, first, last);
    } catch (error) {
      if (page === 1) {
        throw new Error(
          `This run cannot read the spend history of ServiceSpendingStorage ${address} on ${hre.network.name} ` +
            `(BaseServiceSpendRecorded at block ${first}): ${(error as Error).message}. It reads that history to ` +
            'tell whether the storage holds base spends, which a new one would lose. Run the deploy again with a ' +
            'provider that serves these logs.',
        );
      }
      page = Math.max(1, Math.floor(page / 2));
      ceiling = page;
      continue;
    }
    for (const event of events) {
      // A log the storage's ABI does not decode may be a spend all the same, so it refuses the run, never skipped.
      if (!('args' in event)) {
        throw new Error(
          `This run cannot decode the BaseServiceSpendRecorded log at block ${event.blockNumber} of ` +
            `ServiceSpendingStorage ${address} on ${hre.network.name}. It reads every spend that storage recorded ` +
            'to tell whether it holds base spends, which a new one would lose.',
        );
      }
      const { firstEpoch, epochSpends } = event.args as unknown as { firstEpoch: bigint; epochSpends: bigint[] };
      spends += 1;
      epochSpends.forEach((part, i) => {
        if (BigInt(part) > 0n) epochs.add(Number(firstEpoch) + i);
      });
    }
    first = last + 1;
    page = Math.min(page * 2, ceiling);
  }
  return { fromBlock, toBlock, spends, epochs: [...epochs].sort((a, b) => a - b) };
}

/**
 * The block the spend history of the recorded `ServiceSpendingStorage` is read
 * from: its `deploymentBlock`. Where its record has none, the Hub's: only the
 * `PublishingConviction` the Hub names records a spend. From block 0 where
 * neither is known.
 */
export function spendHistoryStart(hre: HardhatRuntimeEnvironment): number {
  const blockOf = (name: string): number | undefined => {
    const block = (hre.helpers.contractDeployments.contracts[name] as { deploymentBlock?: unknown } | undefined)
      ?.deploymentBlock;
    return typeof block === 'number' && Number.isInteger(block) && block >= 0 ? block : undefined;
  };
  return blockOf('ServiceSpendingStorage') ?? blockOf('Hub') ?? 0;
}

/** The epochs a spend history holds base spends in, for a message. */
export function spendsIn(history: { epochs: number[] }): string {
  const { epochs } = history;
  return epochs.length === 1
    ? `epoch ${epochs[0]}`
    : `${epochs.length} epochs, from ${epochs[0]} to ${epochs[epochs.length - 1]}`;
}

/** The blocks a spend history was read over, for a message. */
export function blocksRead(history: SpendHistory): string {
  return `read from block ${history.fromBlock} to ${history.toBlock}`;
}

/** A marketplace storage the Hub names at `named`, which a run would start over. */
export type StorageReset = { name: string; named: string };

/**
 * The marketplace storages a run's deployments would start over, read at step
 * 000: a `QueryInferenceStorage` or `ServiceSubscriptionsStorage` the run
 * deploys (not `deployed: true`) while the Hub names one, at any address, and
 * the `ServiceSpendingStorage` recorded to redeploy at the address the Hub
 * names (`spendingReplaced`, from `requireServiceSpendingStorage`, which
 * refuses every other way to replace that one). A reused
 * `QueryInferenceStorage` or `ServiceSubscriptionsStorage` the Hub does not
 * name while it names another is refused: a run that deployed it stopped
 * before its Hub transaction, and this one would neither register it nor keep
 * the one the Hub names on record.
 */
export async function deployResets(
  hre: HardhatRuntimeEnvironment,
  spendingReplaced?: string,
): Promise<StorageReset[]> {
  const file = `deployments/${hre.network.name}_contracts.json`;
  const resets: StorageReset[] = [];
  for (const name of ['QueryInferenceStorage', 'ServiceSubscriptionsStorage']) {
    const named = await hubNames(hre, name);
    if (named === undefined) continue;
    if (!hre.helpers.isDeployed(name)) {
      resets.push({ name, named });
      continue;
    }
    const recorded = (hre.helpers.contractDeployments.contracts[name] as { evmAddress?: string }).evmAddress;
    if (recorded !== undefined && recorded.toLowerCase() === named.toLowerCase()) continue;
    throw new Error(
      `${file} records ${name} as deployed ${recorded === undefined ? 'with no address' : `at ${recorded}`}, but the ` +
        `Hub ${recordedHub(hre)} names ${named}: it is recorded and not registered, so this run would neither ` +
        'register it nor keep the one the Hub names on record. ' +
        (hre.network.config.environment === 'mainnet'
          ? ''
          : 'If the run that deployed it printed a Hub transaction that is not sent yet, sending it registers it ' +
            "in place of the one the Hub names, which starts that one's state over. ") +
        `To keep the one the Hub names, record it (contracts.${name}, at ${named}, deployed true), and run the ` +
        'deploy again.',
    );
  }
  if (spendingReplaced !== undefined) resets.push({ name: 'ServiceSpendingStorage', named: spendingReplaced });
  return resets;
}

/**
 * The marketplace storages the Hub transaction of a run would start over, read
 * at step 998: each of `MARKETPLACE_STORAGE_STATE` the transaction registers
 * (`newContracts`) while the Hub names another.
 */
export async function hubResets(hre: HardhatRuntimeEnvironment): Promise<StorageReset[]> {
  const resets: StorageReset[] = [];
  for (const name of Object.keys(MARKETPLACE_STORAGE_STATE)) {
    const registered = hre.helpers.newContracts.find((c) => c.name === name);
    if (registered === undefined) continue;
    const named = await hubNames(hre, name);
    if (named !== undefined && named.toLowerCase() !== String(registered.addr).toLowerCase()) {
      resets.push({ name, named });
    }
  }
  return resets;
}

/**
 * Where a run checks the storages it would start over: step 000 (`deploy`), or
 * step 998 (`hub`), right before the Hub transaction.
 */
export type ResetStage = 'deploy' | 'hub';

/** Why a run may not start the state of the storages it would over, as `decideStateResets` finds it first. */
export type ResetRefusal =
  /** A mainnet network, where only a migration replaces them. */
  | { reason: 'mainnet' }
  /** At step 998: step 000 of this run kept no checkpoint of the `ServiceSpendingStorage` it starts over. */
  | { reason: 'noCheckpoint' }
  /**
   * The `ServiceSpendingStorage` holds base spends: recorded since it was
   * deployed, or at 998 since step 000's checkpoint.
   */
  | { reason: 'spends'; history: SpendHistory }
  /** The `ServiceSpendingStorage`'s effective cap is above 0: the write barrier is down. */
  | { reason: 'cap'; cap: bigint }
  /** `STATE_RESET_VARIABLE` does not name the network: `value`, or unset. */
  | { reason: 'variable'; value: string | undefined };

/**
 * What `decideStateResets` decides: a refusal, or that the run may go on, with
 * the last block of the `ServiceSpendingStorage`'s spend history it read, by
 * the storage's address, where it starts one over.
 */
export type ResetDecision =
  | { refusal: ResetRefusal }
  | { refusal?: undefined; checkpoint?: { storage: string; block: number } };

/**
 * Whether a run may start the state of `resets` over, at `stage`, by these
 * rules in this order, the first that fails deciding:
 *   - not on a mainnet network: keeping that state takes a migration, which no
 *     deploy step runs;
 *   - a `ServiceSpendingStorage` among them holds no base spends and its
 *     effective cap is 0, so no account records one in it before the Hub
 *     transaction registers the new one. The cap is read first, then the
 *     spend history: at step 000 from where `spendHistoryStart` says, and at
 *     998 from the block after the last one 000 read, where a spend recorded
 *     since would be. So a spend recorded before 998's read is found, a cap
 *     above 0 is found at either read, and after 998 the cap must stay 0
 *     until the transaction is mined, which the run logs. A refusal over
 *     spends comes before one over the cap. At 998, a run whose step 000 kept
 *     no checkpoint of it is refused: it cannot tell what was recorded since;
 *   - `STATE_RESET_VARIABLE` names the network.
 */
export async function decideStateResets(
  hre: HardhatRuntimeEnvironment,
  resets: StorageReset[],
  stage: ResetStage,
): Promise<ResetDecision> {
  if (hre.network.config.environment === 'mainnet') return { refusal: { reason: 'mainnet' } };
  let checkpoint: { storage: string; block: number } | undefined;
  const spending = resets.find((r) => r.name === 'ServiceSpendingStorage');
  if (spending !== undefined) {
    const key = spending.named.toLowerCase();
    const storage = await hre.ethers.getContractAt('ServiceSpendingStorage', spending.named);
    const cap = BigInt(await storage.effectiveBaseServiceCap());
    const since = stage === 'hub' ? hre.helpers.spendCheckpoints.get(key) : undefined;
    if (stage === 'hub' && since === undefined) return { refusal: { reason: 'noCheckpoint' } };
    const history = await readSpendHistory(
      hre,
      spending.named,
      since === undefined ? spendHistoryStart(hre) : since + 1,
    );
    if (history.spends > 0) return { refusal: { reason: 'spends', history } };
    if (cap !== 0n) return { refusal: { reason: 'cap', cap } };
    checkpoint = { storage: key, block: history.toBlock };
  }
  const value = process.env[STATE_RESET_VARIABLE];
  if (value !== hre.network.name) return { refusal: { reason: 'variable', value } };
  return { checkpoint };
}

/** The message of a refusal to start the state of `resets` over at `stage`, which says what to do instead. */
export function resetRefusalMessage(
  hre: HardhatRuntimeEnvironment,
  resets: StorageReset[],
  stage: ResetStage,
  refusal: ResetRefusal,
): string {
  const network = hre.network.name;
  const file = `deployments/${network}_contracts.json`;
  const many = resets.length > 1;
  const opening = resetOpening(hre, resets, stage);
  const keep = `record ${many ? 'each' : 'it'} in ${file} at the address the Hub names, deployed true`;
  // At 998 the run has deployed its contracts and recorded them, and a refusal registers none of them.
  const after =
    stage === 'deploy'
      ? ''
      : 'So step 998 neither prints nor sends the Hub transaction: nothing this run deployed is registered, and ' +
        `${file} records all of it as deployed, which a later run would reuse and never register. There, set ` +
        listed(hre.helpers.newContracts.map((c) => `contracts.${c.name}.deployed`)) +
        ' to false, so the next run deploys each again, and record ' +
        listed(resets.map((r) => `contracts.${r.name} at ${r.named}`)) +
        `, the address the Hub names, where deployed true keeps ${many ? 'each' : 'it'}. Then run the deploy again.`;
  switch (refusal.reason) {
    case 'mainnet':
      return (
        opening +
        'On a mainnet network the deploy never does that: keeping that state takes a migration, which this deploy ' +
        'does not do. ' +
        (stage === 'deploy' ? `To keep ${many ? 'them' : 'it'}, ${keep}, and run the deploy again.` : after)
      );
    case 'noCheckpoint':
      return (
        opening +
        'Step 000 of this run did not read the ServiceSpendingStorage for base spends, so this run cannot tell ' +
        'whether any were recorded since. ' +
        after
      );
    case 'spends':
      return (
        opening +
        `The ServiceSpendingStorage holds base spends, in ${spendsIn(refusal.history)}` +
        `${stage === 'hub' ? ', recorded since step 000 of this run read it' : ''}. ${KEEPS_SPENDS} Moving them to ` +
        `a new one needs a migration that keeps them, which this deploy does not do, whatever ` +
        `${STATE_RESET_VARIABLE} says. ` +
        (stage === 'deploy'
          ? 'Set contracts.ServiceSpendingStorage.deployed back to true, so this run reuses it, and run the deploy ' +
            'again.'
          : after)
      );
    case 'cap':
      return (
        opening +
        `The ServiceSpendingStorage's effective cap per window (effectiveBaseServiceCap) is ${refusal.cap}, so an ` +
        'account could record a base spend in it before the Hub transaction is mined, which the new one would not ' +
        'hold. Have the Hub owner set the cap per window to 0 (on the storage itself before 1.1.0, in ' +
        'ParametersStorage from 1.1.0) and keep it there until the Hub transaction is mined. ' +
        (stage === 'deploy' ? 'Then run the deploy again.' : after)
      );
    case 'variable':
      return (
        opening +
        'A migration that keeps that state is the alternative, which this deploy does not do. On a network that ' +
        `is not a mainnet one a run may start it over only where ${STATE_RESET_VARIABLE} names the network, and ` +
        `${refusal.value === undefined || refusal.value === '' ? 'it is not set' : `it names ${refusal.value}`}. ` +
        (stage === 'deploy'
          ? `To start it over, run the deploy again with ${STATE_RESET_VARIABLE}=${network}; to keep ` +
            `${many ? 'them' : 'it'}, ${keep}, and run the deploy again.`
          : after)
      );
  }
}

/**
 * How a message about starting the state of `resets` over at `stage` opens:
 * what the run would register, and what that discards.
 */
function resetOpening(hre: HardhatRuntimeEnvironment, resets: StorageReset[], stage: ResetStage): string {
  const many = resets.length > 1;
  return (
    `${stage === 'deploy' ? 'This run' : "This run's Hub transaction"} would register ` +
    `${many ? 'new, empty storages' : 'a new, empty storage'} in place of ` +
    listed(resets.map((r) => `the ${r.name} at ${r.named}`)) +
    ` the Hub names on ${hre.network.name}, which starts ${many ? 'their' : 'its'} state over and discards what ` +
    `${many ? 'each holds' : 'it holds'} (${stateOf(resets.map((r) => r.name))}). `
  );
}

/**
 * Refuse a run that would start the state of a marketplace storage the Hub
 * names over (`resets`) where that is not allowed (`decideStateResets`), with
 * a message that says what to do instead (`resetRefusalMessage`). Step 000
 * (`stage` deploy) runs it last, and keeps the last block of the spend history
 * it read (`Helpers.spendCheckpoints`); step 998 (`stage` hub) right before it
 * prints or sends the Hub transaction, so the write barrier is checked over the
 * whole run. What it allows, it logs.
 */
export async function requireStateResets(
  hre: HardhatRuntimeEnvironment,
  resets: StorageReset[],
  stage: ResetStage,
): Promise<void> {
  if (resets.length === 0) return;
  const decision = await decideStateResets(hre, resets, stage);
  if (decision.refusal !== undefined) throw new Error(resetRefusalMessage(hre, resets, stage, decision.refusal));
  if (stage === 'deploy' && decision.checkpoint !== undefined) {
    hre.helpers.spendCheckpoints.set(decision.checkpoint.storage, decision.checkpoint.block);
  }
  console.log(
    `[${STATE_RESET_VARIABLE}] ${resetOpening(hre, resets, stage)}` +
      `${STATE_RESET_VARIABLE} names ${hre.network.name}, so the ${stage === 'deploy' ? 'run' : 'Hub transaction'} ` +
      'goes on.' +
      (decision.checkpoint !== undefined
        ? " Keep the ServiceSpendingStorage's cap at 0 until the Hub transaction is mined."
        : ''),
  );
}
