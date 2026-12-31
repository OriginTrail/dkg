// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DkgNodePlugin } from '../src/DkgNodePlugin.js';
import { mergeOpenClawConfig, type AdapterEntryConfig } from '../src/setup.js';
import type { DkgOpenClawConfig, OpenClawPluginApi } from '../src/types.js';

const manifest = JSON.parse(readFileSync(new URL('../openclaw.plugin.json', import.meta.url), 'utf8'));

/** The names of the tools the adapter registers with this configuration. */
async function registered(config: Pick<DkgOpenClawConfig, 'memory' | 'channel'>): Promise<string[]> {
  const names: string[] = [];
  const plugin = new DkgNodePlugin({ daemonUrl: 'http://127.0.0.1:1', dkgHome: '/no-such-home', ...config });
  const api: OpenClawPluginApi = {
    config: {}, registrationMode: 'full', registerTool: (tool) => { names.push(tool.name); },
    registerHook() {}, registerMemoryCapability() {}, on() {}, logger: { info() {}, warn() {}, debug() {} },
  };
  plugin.register(api);
  await plugin.stop();
  return names;
}

/**
 * What a settings schema refuses in `value`, for the keywords that a channel's settings need. Any other keyword counts
 * as a refusal, so that a new constraint cannot go unchecked.
 */
function refusals(schema: Record<string, any>, value: unknown, at = 'dkg-ui'): string[] {
  const { type, properties = {}, required = [], additionalProperties = true, description: _, ...unread } = schema;
  const found = Object.keys(unread).map((keyword) => `${at}: "${keyword}" is not checked here`);
  const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  if (type !== undefined && type !== actual && !(type === 'integer' && Number.isInteger(value))) {
    return [...found, `${at}: ${actual} where ${type} is asked for`];
  }
  if (actual !== 'object') return found;
  const settings = value as Record<string, unknown>;
  for (const name of required) if (!(name in settings)) found.push(`${at}.${name}: missing`);
  for (const [name, setting] of Object.entries(settings)) {
    const rule = properties[name] ?? additionalProperties;
    if (rule === false) found.push(`${at}.${name}: not allowed`);
    else if (rule !== true) found.push(...refusals(rule, setting, `${at}.${name}`));
  }
  return found;
}

/** The `channels.dkg-ui` that `dkg openclaw setup` leaves in an openclaw.json that held `before`. */
function writtenBySetup(before: object, channel: AdapterEntryConfig['channel']): unknown {
  const folder = mkdtempSync(join(tmpdir(), 'manifest-channel-'));
  try {
    const file = join(folder, 'openclaw.json');
    writeFileSync(file, JSON.stringify(before));
    mergeOpenClawConfig(file, '/adapter', { daemonUrl: 'http://127.0.0.1:9200', memory: { enabled: true }, channel }, folder);
    return JSON.parse(readFileSync(file, 'utf8')).channels['dkg-ui'];
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

describe('what openclaw.plugin.json tells OpenClaw about the adapter', () => {
  // OpenClaw 2026.5.2 and newer refuse every tool that contracts.tools doesn't name.
  it.each([
    ['memory and channel off', { memory: { enabled: false }, channel: { enabled: false } }],
    ['memory and channel on', { memory: { enabled: true }, channel: { enabled: true, port: 0 } }],
  ])('names exactly the tools the adapter registers (%s)', async (_, config) => {
    const names = await registered(config);
    expect(names.length).toBeGreaterThan(0);
    expect([...manifest.contracts.tools].sort()).toEqual([...names].sort());
  });

  // Without channelConfigs OpenClaw 2026.4.24 and newer print a warning at every start and command.
  it('describes the settings of every channel it names', () => {
    expect(Object.keys(manifest.channelConfigs)).toEqual(manifest.channels);
    expect(manifest.channelConfigs['dkg-ui'].schema.type).toBe('object');
  });

  it.each([
    ['nothing', {}, { enabled: true }, { enabled: true, port: 9201 }],
    ['the channel switched off and a port of its own', {}, { enabled: false, port: 9300 }, { enabled: false, port: 9300 }],
    ['an entry with only `enabled`', { channels: { 'dkg-ui': { enabled: false } } }, { enabled: true }, { enabled: false, port: 9201 }],
  ])('accepts what setup writes over %s', (_, before, channel, written) => {
    const settings = writtenBySetup(before, channel);
    expect(settings).toEqual(written);
    expect(refusals(manifest.channelConfigs['dkg-ui'].schema, settings)).toEqual([]);
  });

  it.each([
    [{ enabled: true }],
    [{ port: 9300 }],
    [{ enabled: true, port: 9300, retries: 3, label: 'chat', limits: { perMinute: 5 } }],
  ])('accepts settings that somebody already has: %o', (settings) => {
    expect(refusals(manifest.channelConfigs['dkg-ui'].schema, settings)).toEqual([]);
  });

  it.each([[{ enabled: 'yes' }], [{ port: '9201' }]])('refuses a setting of the wrong type: %o', (settings) => {
    expect(refusals(manifest.channelConfigs['dkg-ui'].schema, settings)).not.toEqual([]);
  });
});
