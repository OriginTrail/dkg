// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DkgNodePlugin } from '../src/DkgNodePlugin.js';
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
  it('describes the settings of every channel it names, as setup writes them', () => {
    expect(Object.keys(manifest.channelConfigs)).toEqual(manifest.channels);
    const { schema } = manifest.channelConfigs['dkg-ui'];
    expect(schema).toMatchObject({ type: 'object', properties: { enabled: { type: 'boolean' }, port: { type: 'number' } } });
    expect(schema.additionalProperties).not.toBe(false); // settings somebody has added stay allowed
  });
});
