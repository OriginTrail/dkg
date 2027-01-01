import {
  createRfc64InventoryOperationsViewV1,
  createRfc64SwmAuthorInventoryOperationsViewV1,
  openInventoryV1,
  type Rfc64InventoryV1Foundation,
  type Rfc64InventoryV1OperationsV1,
  type Rfc64SwmAuthorInventoryOperationsV1,
  type Rfc64SwmInventorySummaryOperationsV1,
} from './inventory-v1/index.js';
import {
  type Rfc64ControlObjectOperationsV1,
  type Rfc64ControlObjectStoreV1,
} from './control-object-store-v1.js';
import { openRfc64ControlObjectStoreForOwnedPersistenceRootV1 } from './control-object-store-v1-internal.js';
import {
  type Rfc64KaBundleOperationsV1,
  type Rfc64KaBundleStoreV1,
} from './ka-bundle-store-v1.js';
import { openRfc64KaBundleStoreForOwnedPersistenceRootV1 } from './ka-bundle-store-v1-internal.js';
import { sweepOldBundles } from './bundle-retention.js';
import { readRfc64AppliedCatalogV1 } from './applied-catalog-authority-transition-v1.js';
import { resolveRfc64PersistenceRootV1 } from './persistence-layout-v1.js';
import { getRfc64PersistenceRootOwnershipForInventoryV1 } from
  './persistence-root-ownership-v1-internal.js';
import {
  createRfc64FinalizedPrivatePlacementRepairStoreV1,
  type Rfc64FinalizedPrivatePlacementRepairV1,
  type Rfc64FinalizedPrivatePlacementRepairStoreV1,
} from './finalized-private-placement-repair-store-v1.js';
import {
  createRfc64UnregisteredAuthoritySeedStoreV1,
  type Rfc64UnregisteredAuthoritySeedRecordV1,
  type Rfc64UnregisteredAuthoritySeedStoreV1,
} from './unregistered-authority-seed-store-v1.js';
import {
  openRfc64OwedShareInventoryStoreForOwnedPersistenceRootV1,
  type Rfc64OwedShareInventoryStoreV1,
} from './owed-share-inventory-store-v1.js';
import {
  openRfc64ListedArrivalStoreForOwnedPersistenceRootV1,
  type Rfc64ListedArrivalStoreV1,
} from './listed-arrival-store-v1.js';

export interface OpenRfc64PersistenceOptionsV1 {
  /** Yield after each non-terminal fixed-size startup purge batch. */
  readonly yieldAfterPurgeBatch: () => Promise<void>;
}

/** One lifecycle owner for every RFC-64 resource protected by the inventory lease. */
export interface Rfc64PersistenceV1 {
  readonly rootPath: string;
  /** Non-owning inventory operations; lifecycle methods remain private to this owner. */
  readonly inventory: Rfc64InventoryV1OperationsV1;
  /** Feature-owned SWM-only live-set persistence capability. */
  readonly swmAuthorInventory: Rfc64SwmAuthorInventoryOperationsV1;
  /** How full each signed share inventory is, read from its head alone. */
  readonly swmInventorySummaries: Rfc64SwmInventorySummaryOperationsV1;
  /** Durable post-confirmation work that must survive catalog delivery failures. */
  readonly finalizedPrivatePlacementRepairs: Rfc64FinalizedPrivatePlacementRepairStoreV1;
  /** Signed inventory rows that committed shares admitted behind a closed authoring lane owe. */
  readonly owedShareInventories: Omit<Rfc64OwedShareInventoryStoreV1, 'close'>;
  /** When the assets of other authors' lists arrived on this node, and which have expired here. */
  readonly listedArrivals: Omit<Rfc64ListedArrivalStoreV1, 'close'>;
  /** Keyed owner-signed unregistered authority seeds; a point lookup per (network, graph). */
  readonly unregisteredAuthoritySeeds: Rfc64UnregisteredAuthoritySeedStoreV1;
  /** Non-owning cache operations; lifecycle methods remain private to this owner. */
  readonly controlObjects: Rfc64ControlObjectOperationsV1;
  /** Durable content-addressed opaque KA bundles served by the native catalog transport. */
  readonly kaBundles: Rfc64KaBundleOperationsV1;
  readonly closed: boolean;
  /** Drain every durable content store before releasing inventory ownership. */
  close(): Promise<void>;
}

class OwnedRfc64PersistenceV1 implements Rfc64PersistenceV1 {
  #closed = false;
  #closePromise: Promise<void> | null = null;
  readonly #ownedInventory: Rfc64InventoryV1Foundation;
  readonly #ownedControlObjectStore: Rfc64ControlObjectStoreV1;
  readonly #ownedKaBundleStore: Rfc64KaBundleStoreV1;
  readonly #ownedOwedShareInventories: Rfc64OwedShareInventoryStoreV1;
  readonly #ownedListedArrivals: Rfc64ListedArrivalStoreV1;
  readonly inventory: Rfc64InventoryV1OperationsV1;
  readonly swmAuthorInventory: Rfc64SwmAuthorInventoryOperationsV1;
  readonly swmInventorySummaries: Rfc64SwmInventorySummaryOperationsV1;
  readonly finalizedPrivatePlacementRepairs: Rfc64FinalizedPrivatePlacementRepairStoreV1;
  readonly owedShareInventories: Omit<Rfc64OwedShareInventoryStoreV1, 'close'>;
  readonly listedArrivals: Omit<Rfc64ListedArrivalStoreV1, 'close'>;
  readonly unregisteredAuthoritySeeds: Rfc64UnregisteredAuthoritySeedStoreV1;
  readonly controlObjects: Rfc64ControlObjectOperationsV1;
  readonly kaBundles: Rfc64KaBundleOperationsV1;

  constructor(
    readonly rootPath: string,
    ownedInventory: Rfc64InventoryV1Foundation,
    ownedControlObjectStore: Rfc64ControlObjectStoreV1,
    ownedKaBundleStore: Rfc64KaBundleStoreV1,
    finalizedPrivatePlacementRepairs: Rfc64FinalizedPrivatePlacementRepairStoreV1,
    unregisteredAuthoritySeeds: Rfc64UnregisteredAuthoritySeedStoreV1,
    owedShareInventories: Rfc64OwedShareInventoryStoreV1,
    listedArrivals: Rfc64ListedArrivalStoreV1,
  ) {
    this.#ownedInventory = ownedInventory;
    this.#ownedControlObjectStore = ownedControlObjectStore;
    this.#ownedKaBundleStore = ownedKaBundleStore;
    this.#ownedOwedShareInventories = owedShareInventories;
    this.#ownedListedArrivals = listedArrivals;
    this.listedArrivals = listedArrivals;
    this.inventory = createRfc64InventoryOperationsViewV1(
      ownedInventory,
      () => this.requireOpen(),
    );
    this.swmAuthorInventory = createRfc64SwmAuthorInventoryOperationsViewV1(
      ownedInventory,
      () => this.requireOpen(),
    );
    this.swmInventorySummaries = Object.freeze({
      listSwmAuthorInventorySummariesV1: () => {
        this.requireOpen();
        return ownedInventory.listSwmAuthorInventorySummariesV1();
      },
    });
    this.finalizedPrivatePlacementRepairs = Object.freeze({
      readFailure: (repair: Rfc64FinalizedPrivatePlacementRepairV1) => {
        this.requireOpen();
        return finalizedPrivatePlacementRepairs.readFailure(repair);
      },
      writeFailure: (...args: Parameters<Rfc64FinalizedPrivatePlacementRepairStoreV1['writeFailure']>) => {
        this.requireOpen();
        finalizedPrivatePlacementRepairs.writeFailure(...args);
      },
      writeFailures: (...args: Parameters<Rfc64FinalizedPrivatePlacementRepairStoreV1['writeFailures']>) => {
        this.requireOpen();
        finalizedPrivatePlacementRepairs.writeFailures(...args);
      },
      listAsync: async (signal: AbortSignal) => {
        this.requireOpen();
        const repairs = await finalizedPrivatePlacementRepairs.listAsync(signal);
        this.requireOpen();
        return repairs;
      },
      list: () => {
        this.requireOpen();
        return finalizedPrivatePlacementRepairs.list();
      },
      put: async (repair: Readonly<Rfc64FinalizedPrivatePlacementRepairV1>) => {
        this.requireOpen();
        await finalizedPrivatePlacementRepairs.put(repair);
        this.requireOpen();
      },
      delete: async (repair: Readonly<Rfc64FinalizedPrivatePlacementRepairV1>) => {
        this.requireOpen();
        await finalizedPrivatePlacementRepairs.delete(repair);
        this.requireOpen();
      },
    });
    this.owedShareInventories = Object.freeze({
      unreadableAtOpen: owedShareInventories.unreadableAtOpen,
      list: () => {
        this.requireOpen();
        return owedShareInventories.list();
      },
      put: async (marker: Parameters<Rfc64OwedShareInventoryStoreV1['put']>[0]) => {
        this.requireOpen();
        await owedShareInventories.put(marker);
      },
      delete: async (marker: Parameters<Rfc64OwedShareInventoryStoreV1['delete']>[0]) => {
        this.requireOpen();
        await owedShareInventories.delete(marker);
      },
    });
    this.unregisteredAuthoritySeeds = Object.freeze({
      read: async (
        ...input: Parameters<Rfc64UnregisteredAuthoritySeedStoreV1['read']>
      ) => {
        this.requireOpen();
        return unregisteredAuthoritySeeds.read(...input);
      },
      put: async (record: Readonly<Rfc64UnregisteredAuthoritySeedRecordV1>) => {
        this.requireOpen();
        await unregisteredAuthoritySeeds.put(record);
        this.requireOpen();
      },
    });
    this.controlObjects = createControlObjectOperationsView(ownedControlObjectStore);
    this.kaBundles = createKaBundleOperationsView(ownedKaBundleStore);
  }

  get closed(): boolean {
    return this.#closed;
  }

  close(): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    this.#closed = true;
    this.#closePromise = this.closeOwnedResources();
    return this.#closePromise;
  }

  private async closeOwnedResources(): Promise<void> {
    const failures: unknown[] = [];
    const cacheClosures = await Promise.allSettled([
      this.#ownedControlObjectStore.close(),
      this.#ownedKaBundleStore.close(),
      this.#ownedOwedShareInventories.close(),
      this.#ownedListedArrivals.close(),
    ]);
    for (const outcome of cacheClosures) {
      if (outcome.status === 'rejected') failures.push(outcome.reason);
    }
    try {
      this.#ownedInventory.close();
    } catch (cause) {
      failures.push(cause);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) {
      throw new AggregateError(failures, 'RFC-64 persistence resources failed to close');
    }
  }

  private requireOpen(): void {
    if (this.#closed) throw new Error('RFC-64 persistence owner is closed');
  }
}

function createControlObjectOperationsView(
  controlObjectStore: Rfc64ControlObjectStoreV1,
): Rfc64ControlObjectOperationsV1 {
  return Object.freeze({
    namespaceDurability: controlObjectStore.namespaceDurability,
    stageVerifiedObjects:
      controlObjectStore.stageVerifiedObjects.bind(controlObjectStore),
    getVerifiedObject: controlObjectStore.getVerifiedObject.bind(controlObjectStore),
    getVerifiedObjectByDigest:
      controlObjectStore.getVerifiedObjectByDigest.bind(controlObjectStore),
    getContentByDigest: controlObjectStore.getContentByDigest.bind(controlObjectStore),
  });
}

function createKaBundleOperationsView(
  kaBundleStore: Rfc64KaBundleStoreV1,
): Rfc64KaBundleOperationsV1 {
  return Object.freeze({
    namespaceDurability: kaBundleStore.namespaceDurability,
    putKaBundle: kaBundleStore.putKaBundle.bind(kaBundleStore),
    readKaBundleByDigest: kaBundleStore.readKaBundleByDigest.bind(kaBundleStore),
  });
}

/**
 * Acquire the inventory lease, finish bounded stale-candidate cleanup, then
 * open the immutable control-object and KA-bundle caches under that ownership boundary.
 */
export async function openRfc64PersistenceV1(
  dataDir: string,
  options: OpenRfc64PersistenceOptionsV1,
): Promise<Rfc64PersistenceV1> {
  const yieldAfterPurgeBatch = options?.yieldAfterPurgeBatch;
  if (typeof yieldAfterPurgeBatch !== 'function') {
    throw new TypeError('yieldAfterPurgeBatch must be a function');
  }

  const rootPath = resolveRfc64PersistenceRootV1(dataDir);
  const inventory = await openInventoryV1(dataDir);
  let controlObjectStore: Rfc64ControlObjectStoreV1 | undefined;
  let kaBundleStore: Rfc64KaBundleStoreV1 | undefined;
  try {
    for (;;) {
      const batch = inventory.purgeNextStartupStaleCandidateBatch();
      if (batch.done) break;
      await yieldAfterPurgeBatch();
    }
    const ownership = getRfc64PersistenceRootOwnershipForInventoryV1(inventory);
    controlObjectStore = await openRfc64ControlObjectStoreForOwnedPersistenceRootV1(ownership);
    kaBundleStore = await openRfc64KaBundleStoreForOwnedPersistenceRootV1(ownership);
    // Startup has the exclusive inventory lease. The stale candidate purge is
    // complete, and no reader or writer has been given the bundle store yet.
    // listAppliedCatalogHeadsV1 includes local authors and staged heads.
    const controlObjects = controlObjectStore;
    await sweepOldBundles(kaBundleStore.rootPath, async function* () {
      for (const appliedHead of inventory.listAppliedCatalogHeadsV1()) {
        const list = await readRfc64AppliedCatalogV1({ controlObjects, appliedHead });
        for (const row of await list.readRows()) yield row.transfer.blobDigest;
      }
    }).catch(() => { /* Leave the cache intact if the inventory cannot be proved. */ });
    const owedShareInventories =
      await openRfc64OwedShareInventoryStoreForOwnedPersistenceRootV1(ownership);
    const listedArrivals = await openRfc64ListedArrivalStoreForOwnedPersistenceRootV1(ownership);
    const finalizedPrivatePlacementRepairs =
      createRfc64FinalizedPrivatePlacementRepairStoreV1(inventory);
    const unregisteredAuthoritySeeds =
      createRfc64UnregisteredAuthoritySeedStoreV1(inventory);
    return new OwnedRfc64PersistenceV1(
      rootPath,
      inventory,
      controlObjectStore,
      kaBundleStore,
      finalizedPrivatePlacementRepairs,
      unregisteredAuthoritySeeds,
      owedShareInventories,
      listedArrivals,
    );
  } catch (cause) {
    const failures: unknown[] = [cause];
    const cacheClosures = await Promise.allSettled([
      controlObjectStore?.close(),
      kaBundleStore?.close(),
    ].filter((operation): operation is Promise<void> => operation !== undefined));
    for (const outcome of cacheClosures) {
      if (outcome.status === 'rejected') failures.push(outcome.reason);
    }
    try {
      inventory.close();
    } catch (closeCause) {
      failures.push(closeCause);
    }
    if (failures.length === 1) throw cause;
    throw new AggregateError(
      failures,
      'RFC-64 persistence startup and owned-resource cleanup failed',
    );
  }
}
