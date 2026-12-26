// SPDX-License-Identifier: Apache-2.0
import { Command } from 'commander';
import type { PrivateContentOpenToAll, PrivateContentOpenToAllPage } from '@origintrail-official/dkg-publisher';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiClient } from '../src/api-client.js';
import { registerKnowledgeAssetCommand } from '../src/commands/knowledge-asset.js';

const asset = (n: number, more: Partial<PrivateContentOpenToAll> = {}): PrivateContentOpenToAll => ({
  ual: `did:dkg:evm:31337/0x1111111111111111111111111111111111111111/${n}`,
  contextGraphId: 'research', state: 'published', assertionVersion: '1', privateTripleCount: n, ...more,
});

describe('dkg ka list-open-private', () => {
  let printed: string[];
  let errors: string[];
  let requested: string[];

  beforeEach(() => {
    printed = [];
    errors = [];
    requested = [];
    vi.spyOn(console, 'log').mockImplementation((line: string) => { printed.push(line); });
    vi.spyOn(console, 'error').mockImplementation((line: string) => { errors.push(line); });
  });
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** Run the command against a node that answers with these pages. */
  async function run(pages: PrivateContentOpenToAllPage[], ...args: string[]): Promise<void> {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      const { pathname, search } = new URL(String(input));
      requested.push(pathname + search);
      return new Response(JSON.stringify(pages[requested.length - 1]), { status: 200 });
    }));
    vi.spyOn(ApiClient, 'connect').mockResolvedValue(new ApiClient(9999, 'token'));
    const program = new Command().name('dkg').exitOverride();
    registerKnowledgeAssetCommand(program);
    await program.parseAsync(['node', 'dkg', 'ka', 'list-open-private', ...args]);
  }

  it('prints every asset of every page', async () => {
    await run([
      { assets: [asset(1, { name: 'paper', subGraphName: 'drafts', state: 'shared' })], unchecked: [], nextCursor: asset(1).ual },
      { assets: [], unchecked: [], nextCursor: asset(2).ual },
      { assets: [asset(3, { assertionVersion: undefined, privateTripleCount: undefined })], unchecked: [] },
    ]);

    expect(requested).toEqual([
      '/api/access/open-private',
      `/api/access/open-private?cursor=${encodeURIComponent(asset(1).ual)}`,
      `/api/access/open-private?cursor=${encodeURIComponent(asset(2).ual)}`,
    ]);
    expect(printed).toEqual([
      `${asset(1).ual}\tshared version 1\tresearch/drafts\tpaper\t1 private triple(s)`,
      `${asset(3).ual}\tpublished\tresearch\t-\tunknown number of private triple(s)`,
      '2 Knowledge Asset(s) with a private part that every node may read.',
    ]);
    expect(errors).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });

  it.each([[], ['--json']])('says when an asset could not be checked, and exits with 1: %j', async (...args: string[]) => {
    const unchecked = [{ ual: asset(2).ual, reason: 'store is busy' }];
    await run([{ assets: [], unchecked, nextCursor: asset(2).ual }, { assets: [asset(3)], unchecked: [] }], ...args);

    if (args.length > 0) expect(JSON.parse(printed.join('\n'))).toEqual({ assets: [asset(3)], unchecked });
    else expect(errors).toEqual([`Could not check ${asset(2).ual}: store is busy`]);
    expect(process.exitCode).toBe(1);
  });
});
