// SPDX-License-Identifier: Apache-2.0
/** How the suite counts writes in a node's log. No devnet needed. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { DevnetNode } from '../_bootstrap/harness';
import type { Graph } from '../absent-member/away-devnet';
import { writesOf } from './letters-devnet';

it('counts what a catch-up wrote of one graph since a place in the log, in both ways of catching up', () => {
  const home = mkdtempSync(join(tmpdir(), 'letters-log-'));
  try {
    const line = (graph: string, text: string): string => `2026-01-01 00:00:00 sync id [DKGAgent] SWM ${text.replace('GRAPH', graph)}\n`;
    const synced = (graph: string, asset: number): string => line(graph, `sync for "GRAPH": materialized snapshot sha256:ab as did:dkg:asset/${asset} (1 triples)`);
    const recovered = (graph: string, asset: number): string => line(graph, `recovery for "GRAPH": committed verified snapshot sha256:cd as did:dkg:asset/${asset} (2 triples)`);
    const before = synced('mine', 1);
    writeFileSync(join(home, 'daemon.log'), before + synced('mine', 1) + recovered('mine', 2) + synced('other', 1) + recovered('mine', 2)
      + line('mine', 'recovery for "GRAPH" from 12D3: replaced 0 roots, 2 exact graphs, 4 data + 6 meta triples'));
    const node = { home } as DevnetNode, graph = { id: 'mine' } as Graph;
    expect([...writesOf(node, graph, before.length)]).toEqual([['did:dkg:asset/1', 1], ['did:dkg:asset/2', 2]]);
    // A log that began anew is shorter than the place, and is read whole.
    expect(writesOf(node, graph, 1_000_000).get('did:dkg:asset/1')).toBe(2);
  } finally { rmSync(home, { recursive: true }); }
});
