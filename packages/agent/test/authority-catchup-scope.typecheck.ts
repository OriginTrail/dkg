import type { DKGAgent } from '../src/index.js';
declare const agent: DKGAgent;
const onError = (_peer: string, _error: unknown): void => {};
agent.queueSyncFromPeerOnConnect('peer', onError, 0, { authorityCatchup: { contextGraphIds: new Set(['graph']) } });
agent.queueSyncFromPeerOnConnect('peer', onError, 0, { authorityCatchup: { contextGraphIds: null } });
// @ts-expect-error An authority catch-up requires an explicit scope.
agent.queueSyncFromPeerOnConnect('peer', onError, 0, { authorityCatchup: {} });
// @ts-expect-error A detached scope can no longer be silently ignored.
agent.queueSyncFromPeerOnConnect('peer', onError, 0, { authorityScopeContextGraphIds: new Set(['graph']) });
// @ts-expect-error A flag cannot imply an accidental whole-scope catch-up.
agent.queueSyncFromPeerOnConnect('peer', onError, 0, { authorityScopeChanged: true });
