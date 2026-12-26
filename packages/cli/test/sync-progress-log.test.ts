import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Logger, syncProgressUsage } from '@origintrail-official/dkg-core';
import {
  formatSyncProgressLine,
  startSyncProgressLog,
  SYNC_PROGRESS_LOG_INTERVAL_MS,
  type SyncProgressSample,
} from '../src/daemon/sync-progress-log.js';

const quiet: SyncProgressSample = {
  graphsRecovering: 0, graphsReached: 0, assetsStored: 0, storedGraphs: 0,
  durableDeferrals: 0, deferredGraphs: 0, peerSkips: 0, skippedPeers: 0,
  probeFailures: 0, probeFailedPeers: 0, storeBusyScans: {},
};

/** A node that restarted and catches up. */
const catchingUp: SyncProgressSample = {
  graphsRecovering: 9, graphsReached: 3, assetsStored: 5210, storedGraphs: 4,
  durableDeferrals: 1240, deferredGraphs: 37, peerSkips: 310, skippedPeers: 12,
  probeFailures: 14, probeFailedPeers: 12, storeBusyScans: { vmReconcile: 1, collectionUpdates: 2 },
};

/** Runs the log over the given samples, one per interval; returns the lines so far after each. */
function logOver(samples: Array<SyncProgressSample | Error>) {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const lines: string[] = [];
  let taken = 0;
  const sampleNow = () => samples[taken] ?? quiet;
  const log = startSyncProgressLog({
    graphsRecovering: () => {
      const sample = sampleNow();
      return sample instanceof Error ? 0 : sample.graphsRecovering;
    },
    emit: (line) => lines.push(line),
    capture: () => {
      const sample = sampleNow();
      taken += 1;
      if (sample instanceof Error) throw sample;
      const { graphsRecovering: _fromTheAgent, ...counted } = sample;
      return counted;
    },
  });
  return { lines, log, taken: () => taken, tick: () => vi.advanceTimersByTime(SYNC_PROGRESS_LOG_INTERVAL_MS) };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  syncProgressUsage.reset();
});

describe('sync_progress line', () => {
  it('is one logfmt record with every figure, and the poll lanes sorted', () => {
    const line = formatSyncProgressLine(300.2, catchingUp);
    expect(line).toBe(
      'sync_progress interval_s=300 graphs_recovering=9 graphs_reached=3 assets_stored=5210 stored_graphs=4 '
      + 'durable_deferrals=1240 deferred_graphs=37 peer_skips=310 skipped_peers=12 '
      + 'probe_failures=14 probe_failed_peers=12 store_busy_scans=collectionUpdates:2,vmReconcile:1',
    );
    const [name, ...tokens] = line.split(' ');
    expect(name).toBe('sync_progress');
    for (const token of tokens) expect(token).toMatch(/^[a-z_]+=[^\s="]+$/);
  });

  it('marks a number of graphs at the bound as 1024 or more, never those that recover or a number of events, and prints - for no busy lane', () => {
    const line = formatSyncProgressLine(300, { ...quiet, graphsRecovering: 1029, storedGraphs: 1024, deferredGraphs: 1023, durableDeferrals: 1024 });
    expect(line).toContain(' graphs_recovering=1029 ');
    expect(line).toContain(' stored_graphs=1024+ ');
    expect(line).toContain(' deferred_graphs=1023 ');
    expect(line).toContain(' durable_deferrals=1024 ');
    expect(line).toMatch(/ store_busy_scans=-$/);
  });

  it('has the fields that the operator guide describes, in its order', () => {
    const guide = readFileSync(new URL('../../../docs/use-dkg/backpressure-observability.md', import.meta.url), 'utf8');
    const section = /\n## Sync progress line\n(.*?)\n## /s.exec(guide)![1]!;
    const fields = (line: string) => line.split(' ').slice(1).map((token) => token.split('=')[0]!);
    const written = fields(formatSyncProgressLine(SYNC_PROGRESS_LOG_INTERVAL_MS / 1000, catchingUp));

    const examples = section.split('\n').filter((line) => line.startsWith('sync_progress '));
    expect(examples).toHaveLength(2);
    for (const example of examples) {
      expect(fields(example)).toEqual(written);
      expect(example).toContain(` interval_s=${SYNC_PROGRESS_LOG_INTERVAL_MS / 1000} `);
    }
    const described = section.split('\n').filter((line) => line.startsWith('| `'))
      .flatMap((row) => [...row.split('|')[1]!.matchAll(/`([a-z_]+)`/g)].map(([, field]) => field!));
    expect(['interval_s', ...described]).toEqual(written);
    // Its rules and exceptions name no field that the line lacks.
    const named = [...section.matchAll(/`([a-z]+(?:_[a-z]+)+)(?:=\d+)?`/g)].map(([, field]) => field!);
    expect([...new Set(named)].filter((field) => field !== 'sync_progress' && !written.includes(field))).toEqual([]);
  });
});

describe('startSyncProgressLog', () => {
  it('is silent while nothing happens, and says once that no graph recovers any more', () => {
    const { lines, tick, taken } = logOver([
      quiet, catchingUp, { ...quiet, graphsRecovering: 2 }, quiet, quiet,
      { ...quiet, probeFailures: 1, probeFailedPeers: 1 }, quiet,
    ]);
    expect(lines).toEqual([]);
    tick();
    expect(taken()).toBe(1);
    expect(lines).toEqual([]);

    tick();
    expect(lines).toEqual([formatSyncProgressLine(300, catchingUp)]);
    // Graphs that recover without any event in the interval are what a stuck node looks like.
    tick();
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('interval_s=300 graphs_recovering=2 graphs_reached=0 assets_stored=0 ');
    // Catch-up ended: one closing line, then silence.
    tick();
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe(formatSyncProgressLine(300, quiet));
    tick();
    expect(lines).toHaveLength(3);

    // Any other figure is worth a line, and needs no closing one.
    tick();
    expect(lines).toHaveLength(4);
    expect(lines[3]).toContain('probe_failures=1 probe_failed_peers=1');
    tick();
    expect(lines).toHaveLength(4);
  });

  it('writes every five minutes until stopped, and skips a failed sample', () => {
    const { lines, tick, log, taken } = logOver([catchingUp, new Error('sample failed'), catchingUp]);
    vi.advanceTimersByTime(SYNC_PROGRESS_LOG_INTERVAL_MS - 1);
    expect(lines).toHaveLength(0);
    vi.advanceTimersByTime(1);
    expect(lines).toHaveLength(1);
    tick();
    expect(lines).toHaveLength(1);
    tick();
    expect(lines).toHaveLength(2);

    log.stop();
    for (let interval = 0; interval < 10; interval += 1) tick();
    expect(lines).toHaveLength(2);
    expect(taken()).toBe(3);
    expect(SYNC_PROGRESS_LOG_INTERVAL_MS).toBe(5 * 60_000);
  });

  it('keeps an interval, its figures and its time, for the next line when the agent cannot say what recovers', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const lines: string[] = [];
    const graphsRecovering = vi.fn(() => 2).mockImplementationOnce(() => { throw new Error('agent stopped'); });
    syncProgressUsage.reset();
    const log = startSyncProgressLog({ graphsRecovering, emit: (line) => lines.push(line) });
    syncProgressUsage.recordDurableDeferral('graph-1');
    vi.advanceTimersByTime(SYNC_PROGRESS_LOG_INTERVAL_MS);
    expect(lines).toEqual([]);
    vi.advanceTimersByTime(2 * SYNC_PROGRESS_LOG_INTERVAL_MS);
    log.stop();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(' interval_s=600 graphs_recovering=2 ');
    expect(lines[0]).toContain(' durable_deferrals=1 ');
    expect(lines[1]).toContain(' interval_s=300 graphs_recovering=2 ');
    expect(lines[1]).toContain(' durable_deferrals=0 ');
  });

  it('counts the first interval from the start of the daemon, whose sync is in the figures, and the next from the line before', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const lines: string[] = [];
    syncProgressUsage.reset();
    const since = Date.now();
    for (let asset = 0; asset < 500; asset += 1) syncProgressUsage.recordAssetStored('graph-1');
    vi.advanceTimersByTime(4 * 60_000);
    expect(lines).toEqual([]);
    const log = startSyncProgressLog({ since, graphsRecovering: () => 1, emit: (line) => lines.push(line) });
    vi.advanceTimersByTime(2 * SYNC_PROGRESS_LOG_INTERVAL_MS);
    log.stop();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(' interval_s=540 graphs_recovering=1 graphs_reached=0 assets_stored=500 ');
    expect(lines[1]).toContain(' interval_s=300 graphs_recovering=1 graphs_reached=0 assets_stored=0 ');
  });

  /** The log over what sync records, with `fails` first writes of a line that the logger refuses. */
  function logThatFails(fails: number, recovering: () => number = () => 0) {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    syncProgressUsage.reset();
    const lines: string[] = [];
    const tried: string[] = [];
    const log = startSyncProgressLog({ graphsRecovering: recovering, emit: (line) => {
      tried.push(line);
      if (tried.length <= fails) throw new Error('log failed');
      lines.push(line);
    } });
    return { lines, tried, log, tick: () => vi.advanceTimersByTime(SYNC_PROGRESS_LOG_INTERVAL_MS) };
  }
  const storeAndFinish = (graph: string, assets: number) => {
    for (let asset = 0; asset < assets; asset += 1) syncProgressUsage.recordAssetStored(graph);
    syncProgressUsage.recordGraphReached(graph);
  };
  const stored = (seconds: number, assets: number) => formatSyncProgressLine(
    seconds, { ...quiet, graphsReached: 1, assetsStored: assets, storedGraphs: 1 });

  it('writes a line that failed once at the next interval, as it was, though nothing happened since', () => {
    const { lines, tried, log, tick } = logThatFails(1);
    storeAndFinish('graph-1', 50);
    tick();
    expect(lines).toEqual([]);
    for (let interval = 0; interval < 3; interval += 1) tick();
    log.stop();
    expect(lines).toEqual([stored(300, 50)]);
    expect(tried).toHaveLength(2);
  });

  it('counts what sync does while a line waits for the line after it, however often the first one fails', () => {
    const { lines, log, tick } = logThatFails(3);
    storeAndFinish('graph-1', 50);
    tick();
    storeAndFinish('graph-2', 7);
    tick();
    tick();
    expect(lines).toEqual([]);
    storeAndFinish('graph-2', 1);
    tick();
    log.stop();
    // The first line keeps its own five minutes. The other three intervals are one line, with the graph once.
    expect(lines).toEqual([stored(300, 50),
      formatSyncProgressLine(900, { ...quiet, graphsReached: 1, assetsStored: 8, storedGraphs: 1 })]);
  });

  it('follows a line with recovering graphs that was written late by the closing one', () => {
    const recovering = [4, 0, 0];
    const { lines, tried, log, tick } = logThatFails(1, () => recovering.shift()!);
    tick();
    tick();
    expect(lines).toEqual([formatSyncProgressLine(300, { ...quiet, graphsRecovering: 4 }), formatSyncProgressLine(300, quiet)]);
    tick();
    log.stop();
    expect(tried).toHaveLength(3);
  });

  it('writes the closing line at the next interval when writing it failed', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const recovering = [9, 0, 0, 0];
    const emit = vi.fn();
    emit.mockImplementationOnce(() => undefined).mockImplementationOnce(() => { throw new Error('log failed'); });
    const log = startSyncProgressLog({ emit, graphsRecovering: () => recovering.shift()! });
    vi.advanceTimersByTime(4 * SYNC_PROGRESS_LOG_INTERVAL_MS);
    log.stop();
    expect(emit).toHaveBeenCalledTimes(3);
    expect(emit.mock.calls[2]![0]).toContain('graphs_recovering=0');
  });

  it('writes what sync recorded through the structured logger by default, one interval at a time', () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const info = vi.spyOn(Logger.prototype, 'info').mockImplementation(() => {});
    syncProgressUsage.reset();
    const log = startSyncProgressLog({ graphsRecovering: () => 3 });
    syncProgressUsage.recordDurableDeferral('graph-1');
    syncProgressUsage.recordDurableDeferral('graph-1');
    syncProgressUsage.recordPeerSkip('peer-1');
    vi.advanceTimersByTime(SYNC_PROGRESS_LOG_INTERVAL_MS);
    log.stop();

    expect(info).toHaveBeenCalledTimes(1);
    const [ctx, line] = info.mock.calls[0]!;
    expect(ctx).toMatchObject({ operationName: 'system' });
    expect(line).toBe('sync_progress interval_s=300 graphs_recovering=3 graphs_reached=0 assets_stored=0 stored_graphs=0 '
      + 'durable_deferrals=2 deferred_graphs=1 peer_skips=1 skipped_peers=1 probe_failures=0 probe_failed_peers=0 store_busy_scans=-');
    // Neither a graph nor a peer is named.
    expect(line).not.toMatch(/graph-1|peer-1/);
  });
});
