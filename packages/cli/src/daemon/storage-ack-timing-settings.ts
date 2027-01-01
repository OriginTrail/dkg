import { resolveStorageAckTiming, type DkgConfig, type StorageAckTiming } from '../config.js';

const UNUSED_DEADLINE_VARIABLE = 'DKG_STORAGE_ACK_HANDLER_DEADLINE_MS';

/**
 * The StorageACK timing of this node, from `storageAck` alone.
 *
 * The environment variable and the top-level `storageAckHandlerDeadlineMs` were documented but
 * never read. Nodes run with them set, some to values that `storageAck` would refuse, so they stay
 * without effect: an update must not change a node's timing or keep it from starting. One line at
 * the start names what is set and the key that counts. Their values are neither checked nor logged.
 */
export function resolveDaemonStorageAckTiming(
  config: Pick<DkgConfig, 'storageAck' | 'storageAckHandlerDeadlineMs'>,
  env: Readonly<Record<string, string | undefined>>,
  log: (message: string) => void,
): StorageAckTiming {
  const timing = resolveStorageAckTiming(config.storageAck);
  const unused = [
    ...(env[UNUSED_DEADLINE_VARIABLE]?.trim() ? [UNUSED_DEADLINE_VARIABLE] : []),
    ...((config.storageAckHandlerDeadlineMs ?? undefined) === undefined ? [] : ['storageAckHandlerDeadlineMs']),
  ];
  if (unused.length > 0) {
    const current = timing.handlerDeadlineMs === 0 ? '0, no limit' : `${timing.handlerDeadlineMs} ms`;
    log(
      `[storage-ack] ${unused.join(' and ')} ${unused.length === 1 ? 'has' : 'have'} no effect and can be removed. `
      + `Only storageAck.handlerDeadlineMs in the config counts (in use: ${current}).`,
    );
  }
  return timing;
}
