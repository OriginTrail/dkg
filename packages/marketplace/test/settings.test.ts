// SPDX-License-Identifier: Apache-2.0
/**
 * The marketplace's settings (settings.ts): the requests each settings route
 * takes, the node config's `marketplace` block each makes, checked as the node
 * checks it when it starts, and what a saved block changes of the one the
 * node runs with.
 */
import { describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import {
  DEFAULT_LANDING,
  MAX_BACKEND_TIMEOUT_MS,
  PlanError,
  checkMarketplaceSettings,
  landingSettingsOf,
  parseLandingSettings,
  parseServiceEdit,
  parseSettingsRequest,
  pendingLandingOf,
  pendingServiceEditOf,
  pendingSettingsOf,
  restartNeeded,
  serviceIdOf,
  settingsOf,
  withLandingSettings,
  withServiceEdit,
  withSettings,
  type MarketplaceConfig,
} from '../src/index.js';

const WALLET = ethers.getAddress(`0x${'a1'.repeat(20)}`);
const OTHER = ethers.getAddress(`0x${'a2'.repeat(20)}`);
const MODEL = 'urn:test:model:settings';
const A = serviceIdOf(MODEL);

const selling = (): MarketplaceConfig => ({
  enabled: true,
  seller: {
    enabled: true,
    services: [
      { model: MODEL, pricePerUnit: '10', backend: { kind: 'openai', baseUrl: 'https://gpu-1.example/v1', model: 'm' } },
      { model: `${MODEL}:local`, pricePerUnit: '10', capacity: 2, backend: { kind: 'llamacpp', baseUrl: 'http://127.0.0.1:8080/v1', model: 'm', timeoutMs: 30_000 } },
    ],
  },
});

describe('the settings requests', () => {
  it('take only what they name, checked', () => {
    expect(parseSettingsRequest({})).toEqual({});
    expect(parseSettingsRequest({ buying: true, selling: false, buyerWallet: WALLET.toLowerCase(), tracUsd: 0.5 })).toEqual({ buying: true, selling: false, buyerWallet: WALLET, tracUsd: 0.5 });
    expect(parseSettingsRequest({ tracUsd: null })).toEqual({ tracUsd: null });
    for (const body of [null, [], 'x', { buying: 'yes' }, { selling: 1 }, { buyerWallet: '0x12' }, { tracUsd: 0 }, { tracUsd: Number.NaN }, { tracUsd: '1' }, { landing: {} }]) {
      expect(() => parseSettingsRequest(body)).toThrow(PlanError);
    }
  });

  it("take a service's settings, and refuse a call service's limits on a model", () => {
    expect(parseServiceEdit({ baseUrl: 'http://127.0.0.1:9090/v1', tools: false, capacity: 3, timeoutMs: 20_000 })).toEqual({
      baseUrl: 'http://127.0.0.1:9090/v1', tools: false, capacity: 3, timeoutMs: 20_000,
    });
    expect(parseServiceEdit({ capacity: null })).toEqual({ capacity: null });
    for (const body of [{ maxRows: 10 }, { maxResultBytes: 10 }, { baseUrl: 'not a url' }, { tools: 'on' }, { capacity: 0 }, { capacity: 1.5 }, { timeoutMs: 0 }, { timeoutMs: MAX_BACKEND_TIMEOUT_MS + 1 }, { price: '1' }]) {
      expect(() => parseServiceEdit(body)).toThrow(PlanError);
    }
  });

  it('take all three landing settings', () => {
    expect(parseLandingSettings({ landingIntervalMinutes: 60, nearLimitShare: 0, stopServingSeconds: 0 })).toEqual({ landingIntervalMinutes: 60, nearLimitShare: 0, stopServingSeconds: 0 });
    for (const body of [
      { nearLimitShare: 0.5, stopServingSeconds: 180 },
      { landingIntervalMinutes: 0, nearLimitShare: 0.5, stopServingSeconds: 180 },
      { landingIntervalMinutes: 60, nearLimitShare: 1.5, stopServingSeconds: 180 },
      { landingIntervalMinutes: 60, nearLimitShare: 0.5, stopServingSeconds: -1 },
      { landingIntervalMinutes: 60, nearLimitShare: 0.5, stopServingSeconds: 180, lastStretchMinutes: 5 },
    ]) {
      expect(() => parseLandingSettings(body)).toThrow(PlanError);
    }
  });
});

describe('the block each setting makes', () => {
  it('turns buying and selling on or off, names the buyer wallet, and sets the rate as the operator\'s or drops it', () => {
    const block = withSettings({ enabled: false, seller: { enabled: false, tickSeconds: 60 } }, { buying: true, selling: true, buyerWallet: WALLET, tracUsd: 0.4 }, 1_000);
    expect(block).toEqual({ enabled: true, buyerWallet: WALLET, seller: { enabled: true, tickSeconds: 60 }, fx: { tracUsd: 0.4, source: 'operator', asOf: 1_000 } });
    expect(withSettings(block, { tracUsd: null }, 2_000)).toEqual({ enabled: true, buyerWallet: WALLET, seller: { enabled: true, tickSeconds: 60 } });
    // A config without a block gets one; the block given is never changed.
    expect(withSettings(undefined, { selling: true }, 0)).toEqual({ seller: { enabled: true } });
    expect(block.fx).toEqual({ tracUsd: 0.4, source: 'operator', asOf: 1_000 });
  });

  it("changes one service's settings, and refuses one the block does not list", () => {
    const before = selling();
    const local = serviceIdOf(`${MODEL}:local`);
    const block = withServiceEdit(before, local.toUpperCase().replace('0X', '0x'), { baseUrl: 'http://127.0.0.1:9090/v1', tools: true, capacity: null, timeoutMs: 20_000 });
    expect(block.seller!.services![1]).toEqual({
      model: `${MODEL}:local`, pricePerUnit: '10', tools: true, backend: { kind: 'llamacpp', baseUrl: 'http://127.0.0.1:9090/v1', model: 'm', timeoutMs: 20_000 },
    });
    expect(withServiceEdit(before, A, { capacity: 6 }).seller!.services![0]!.capacity).toBe(6);
    expect(before.seller!.services![1]!.backend.baseUrl).toBe('http://127.0.0.1:8080/v1');
    expect(() => withServiceEdit(before, `0x${'99'.repeat(32)}`, { tools: false })).toThrow(expect.objectContaining({ code: 'ServiceNotFound', args: [`0x${'99'.repeat(32)}`] }));
    expect(() => withServiceEdit({}, A, { tools: false })).toThrow(expect.objectContaining({ code: 'ServiceNotFound' }));
  });

  it('sets the landing settings, keeping the others', () => {
    const block = withLandingSettings({ seller: { enabled: true, landing: { maxBatchesPerTick: 2 } } }, { landingIntervalMinutes: 30, nearLimitShare: 0.25, stopServingSeconds: 240 });
    expect(block.seller).toEqual({ enabled: true, stopServingSeconds: 240, landing: { maxBatchesPerTick: 2, landingIntervalMinutes: 30, nearLimitShare: 0.25 } });
    expect(withLandingSettings(undefined, { landingIntervalMinutes: 30, nearLimitShare: 0.25, stopServingSeconds: 240 }).seller).toEqual({
      stopServingSeconds: 240, landing: { landingIntervalMinutes: 30, nearLimitShare: 0.25 },
    });
  });
});

describe('the check', () => {
  it('takes a block the node would start with', () => {
    expect(() => checkMarketplaceSettings(selling(), [WALLET])).not.toThrow();
    expect(() => checkMarketplaceSettings({}, [])).not.toThrow();
    expect(() => checkMarketplaceSettings({ buyerWallet: WALLET, fx: { tracUsd: 0.4 } }, [WALLET])).not.toThrow();
  });

  it("refuses one it would not, with the check's own words", () => {
    const refused = (block: MarketplaceConfig, wallets: string[] = [WALLET]) => {
      try {
        checkMarketplaceSettings(block, wallets);
      } catch (err) {
        expect(err).toBeInstanceOf(PlanError);
        return (err as Error).message;
      }
      throw new Error('the check took it');
    };
    expect(refused({ enabled: true, buyerWallet: OTHER })).toMatch(/is not one of this node's operational wallets/);
    expect(refused({ enabled: true }, [])).toMatch(/no operational wallet to default to/);
    expect(refused({ fx: { tracUsd: -1 } })).toMatch(/tracUsd/);
    expect(refused({ seller: { enabled: true } })).toMatch(/must list at least one service/);
    const timeout = selling();
    timeout.seller!.services![0]!.backend.timeoutMs = MAX_BACKEND_TIMEOUT_MS + 1;
    expect(refused(timeout)).toMatch(/timeoutMs must be a whole number of milliseconds/);
    const remote = withServiceEdit(selling(), serviceIdOf(`${MODEL}:local`), { baseUrl: 'http://gpu-2.example/v1' });
    expect(refused(remote)).toMatch(/loopback/);
  });

  it('wraps a check that throws a value that is not an error', () => {
    const block = { get enabled(): boolean { throw 'not an error'; } } as unknown as MarketplaceConfig;
    expect(() => checkMarketplaceSettings(block, [])).toThrow(new PlanError('not an error'));
  });
});

describe('what a saved block changes', () => {
  it('reads the settings a block holds, with their defaults', () => {
    expect(settingsOf(undefined)).toEqual({ buying: false, selling: false, buyerWallet: null, tracUsd: null });
    expect(settingsOf({ enabled: true, buyerWallet: WALLET, seller: { enabled: true }, fx: { tracUsd: 0.4 } })).toEqual({ buying: true, selling: true, buyerWallet: WALLET, tracUsd: 0.4 });
    expect(landingSettingsOf(undefined)).toEqual({ landingIntervalMinutes: DEFAULT_LANDING.landingIntervalMinutes, nearLimitShare: DEFAULT_LANDING.nearLimitShare, stopServingSeconds: 180 });
  });

  it('says a restart is needed for any change, whatever the order of its keys', () => {
    expect(restartNeeded(undefined, undefined)).toBe(false);
    expect(restartNeeded({ enabled: true, seller: { enabled: false } }, { seller: { enabled: false }, enabled: true })).toBe(false);
    expect(restartNeeded({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBe(false);
    expect(restartNeeded({ enabled: true }, { enabled: true, fx: { tracUsd: 1 } })).toBe(true);
    expect(restartNeeded({ enabled: true, buyerWallet: undefined }, { enabled: true })).toBe(false);
    expect(restartNeeded({ enabled: true }, 'not a block')).toBe(true);
  });

  it('answers the settings as saved only when they differ from those that run', () => {
    expect(pendingSettingsOf({ enabled: true }, { enabled: true })).toBeUndefined();
    expect(pendingSettingsOf({ enabled: true }, { enabled: true, seller: { enabled: true } })).toEqual({ buying: true, selling: true, buyerWallet: null, tracUsd: null });
  });

  it("answers a service's settings that changed, as saved", () => {
    const running = selling();
    const local = serviceIdOf(`${MODEL}:local`);
    expect(pendingServiceEditOf(running, running, A)).toBeUndefined();
    // Settings at their defaults are no change.
    expect(pendingServiceEditOf(running, withServiceEdit(running, A, { tools: true, timeoutMs: 60_000 }), A)).toBeUndefined();
    expect(pendingServiceEditOf(running, withServiceEdit(running, local, { baseUrl: 'http://127.0.0.1:9090/v1', capacity: null, tools: true }), local)).toEqual({
      baseUrl: 'http://127.0.0.1:9090/v1', capacity: null, tools: true,
    });
    // A service only one of the two lists has none.
    expect(pendingServiceEditOf({}, running, A)).toBeUndefined();
    expect(pendingServiceEditOf(running, { seller: { services: 'not a list' } }, A)).toBeUndefined();
  });

  it('answers the landing settings as saved only when they differ from those the seller runs with', () => {
    const runs = { landingIntervalMinutes: 120, nearLimitShare: 0.5, stopServingSeconds: 180 };
    expect(pendingLandingOf(runs, undefined)).toBeUndefined();
    expect(pendingLandingOf(runs, withLandingSettings(undefined, { ...runs, nearLimitShare: 0 }))).toEqual({ ...runs, nearLimitShare: 0 });
  });
});
