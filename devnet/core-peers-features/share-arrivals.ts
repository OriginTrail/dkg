// SPDX-License-Identifier: Apache-2.0
/** When a Core applied a share, read from its log lines. No devnet needed. */

/** The time of a log line in ms of the epoch; to the second, as the log has it. */
export function timeOf(line: string): number {
  const at = Date.parse(line.slice(0, 19).replace(' ', 'T'));
  if (Number.isNaN(at)) throw new Error(`a log line without a time: ${line}`);
  return at;
}

/**
 * How long after `sent.at` the Core with these log lines applied the share that `peerId` sent to it, or null when
 * it did not within `limitMs`. The time is the log's, not that of the look: whoever looks late still sees who was
 * slow. The log leaves out the fraction of a second, so a delay is up to a second longer than what this says.
 */
export function arrivalDelay(lines: readonly string[], peerId: string, sent: { op: string; at: number }, limitMs: number): number | null {
  const line = lines.find((text) => text.includes(' event=swm_update_applied ')
    && text.includes(` peer=${peerId} `) && text.includes(` shareOperationId=${sent.op} `));
  if (line === undefined) return null;
  const delay = Math.max(0, timeOf(line) - sent.at);
  return delay <= limitMs ? delay : null;
}
