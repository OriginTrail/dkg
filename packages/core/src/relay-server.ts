import { circuitRelayServer } from '@libp2p/circuit-relay-v2';
import { repairRelayReservationTimers, type RelayReservationTimerRepairOptions } from './relay-reservation-timers.js';

/** Repair the empty reservation store before libp2p starts the service or admits a circuit. */
export function buildRelayServer(
  init: Parameters<typeof circuitRelayServer>[0],
  repairOptions: RelayReservationTimerRepairOptions = {},
): ReturnType<typeof circuitRelayServer> {
  const create = circuitRelayServer(init);
  return (components) => {
    const service = create(components);
    repairRelayReservationTimers(service, repairOptions);
    return service;
  };
}
