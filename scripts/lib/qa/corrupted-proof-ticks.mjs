// The prover ticks of a devnet's Cores that ended with corrupted data: the Core holds the asset the chain asked for, but
// cannot build the proof for it from what it holds. The prover names three such ends (packages/random-sampling/src/prover.ts,
// every return of `kind: 'data-corrupted'`). No node repairs that by itself, so a single one is a fault of the product.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const TICK = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) .*\[(rs\.tick\.[a-z-]+)\](?: (\{.*\}))?/;
const CORRUPTED = new Set(['rs.tick.data-corrupted', 'rs.tick.chain-root-mismatch', 'rs.tick.meta-graph-bug']);

/** The prover ticks in a node's log from `sinceSec` (Unix time) on: how many, and those that ended with corrupted data. */
export function readProofTicks(text, sinceSec) {
  let ticks = 0;
  const corrupted = [];
  for (const line of String(text).split('\n')) {
    const match = TICK.exec(line);
    // The daemon writes the machine's local time, and this runs on the same machine.
    if (!match || Date.parse(`${match[1]}T${match[2]}`) / 1000 < sinceSec) continue;
    ticks += 1;
    if (CORRUPTED.has(match[3])) corrupted.push({ at: `${match[1]} ${match[2]}`, end: match[3], detail: match[4] ?? '' });
  }
  return { ticks, corrupted };
}

/** The live daemon.log of a node and the files rotated before it. */
export function nodeLogText(nodeDir) {
  if (!existsSync(nodeDir)) return '';
  return readdirSync(nodeDir).filter((name) => /^daemon\.log(?:\.\d+)?$/.test(name))
    .map((name) => readFileSync(join(nodeDir, name), 'utf8')).join('\n');
}

/**
 * One line for each Core (nodes 1 to `cores`), as { ok, fail }. A Core whose log shows no tick at all since `sinceSec` fails
 * too: then nothing was looked at.
 */
export function corruptedProofTickLines({ devnetDir, cores, sinceSec }) {
  const lines = { ok: [], fail: [] };
  if (!(sinceSec > 0)) return { ok: [], fail: ['PROOF-DATA the start of the soak is unknown, so no prover tick was checked'] };
  for (let node = 1; node <= cores; node += 1) {
    const { ticks, corrupted } = readProofTicks(nodeLogText(join(devnetDir, `node${node}`)), sinceSec);
    if (ticks === 0) lines.fail.push(`PROOF-DATA core node ${node}: its log has no prover tick since the soak began`);
    else if (corrupted.length === 0) lines.ok.push(`PROOF-DATA core node ${node}: none of its ${ticks} prover log lines reports corrupted data`);
    else {
      const [first] = corrupted;
      lines.fail.push(`PROOF-DATA core node ${node}: ${corrupted.length} proof(s) ended with corrupted data, the first at ${first.at}: ${first.end} ${first.detail.slice(0, 300)}`.trim());
    }
  }
  return lines;
}
