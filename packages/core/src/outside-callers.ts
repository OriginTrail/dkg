// SPDX-License-Identifier: Apache-2.0

/**
 * Work that outlives the call it began in.
 *
 * Node.js hands the values of every `AsyncLocalStorage` on to whatever a call
 * starts: the sockets it opens, the timers it sets, the listeners that run for
 * it. That is right for the call's own steps and wrong for what stays after
 * it. A connection dialled for one short read would run every later request of
 * that peer with the read's cancel signal and its priority.
 *
 * `runOutsideCallers` runs such work as if no call had started it: with the
 * values from when this module was loaded, which is before the node started.
 */
const outside = typeof process === 'undefined' ? undefined
  // Browsers have neither the module nor the values.
  : process.getBuiltinModule?.('node:async_hooks').AsyncLocalStorage.snapshot();

function runOutsideCallers<T>(run: () => T): T {
  return outside === undefined ? run() : outside(run);
}

/** The parts of libp2p's components that open connections and tell others about them. */
interface ConnectionComponents {
  readonly connectionManager: { openConnection(...args: never[]): Promise<unknown> };
  readonly events: { dispatchEvent(event: Event): boolean };
}

/**
 * A libp2p service that keeps connections apart from the call that needed them.
 *
 * Every dial goes through `openConnection`: the node's own, those of the DHT,
 * gossip and relays, and the ones a new stream needs. A connection opened
 * there runs its inbound handlers outside the caller, for as long as it lives,
 * just as a connection the peer opened does. The caller still gets the dial's
 * promise, and the signal it passed still ends the dial. Listeners run outside
 * the caller as well: what they start goes on after it.
 */
export function connectionsOutsideCallers(): (components: ConnectionComponents) => object {
  return ({ connectionManager, events }) => {
    const open = connectionManager.openConnection.bind(connectionManager);
    connectionManager.openConnection = (...args) => runOutsideCallers(() => open(...args));
    const dispatch = events.dispatchEvent.bind(events);
    events.dispatchEvent = event => runOutsideCallers(() => dispatch(event));
    return {};
  };
}
