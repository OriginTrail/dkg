import type { Server, ServerResponse } from 'node:http';

import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { admitContextGraphReadCaller } from '@origintrail-official/dkg-agent/dist/context-graph-read-authority.js';

export function graphStreamGuard(agent: DKGAgent, callerAgentAddress?: string) {
  return async (id: string) => {
    const decision = await agent.resolveContextGraphReadAuthority(id, { callerAgentAddress });
    return admitContextGraphReadCaller(decision, callerAgentAddress).outcome === 'admitted';
  };
}

/** HTTP-layer owner for the daemon's permanent SSE response state. */
export interface DaemonSseRegistry {
  readonly size: number;
  add(response: ServerResponse, canRead?: (id: string) => Promise<boolean>): void;
  broadcastGraph(id: string, message: string): Promise<void>;
  delete(response: ServerResponse): void;
  broadcast(message: string): void;
  closeAll(): void;
}

export function createDaemonSseRegistry(): DaemonSseRegistry {
  type Registration = {
    canRead?: (id: string) => Promise<boolean>;
    tail: Promise<void>;
    pending: number;
  };
  const responses = new Map<ServerResponse, Registration>();
  return {
    get size() {
      return responses.size;
    },
    async broadcastGraph(id, message) {
      // Preserve dispatch order independently per listener. A slow authority
      // check must neither block other listeners nor queue unlimited frames.
      await Promise.all([...responses].map(([response, registration]) => {
        const { canRead } = registration;
        if (!canRead) return;
        if (registration.pending >= 128) {
          responses.delete(response);
          try { response.end(); } catch { /* already closed */ }
          return;
        }
        registration.pending++;
        registration.tail = registration.tail.then(async () => {
          if (responses.get(response) !== registration) return;
          try {
            if (!await canRead(id) || responses.get(response) !== registration) return;
          } catch { return; }
          try { response.write(message); } catch { responses.delete(response); }
        }).finally(() => { registration.pending--; });
        return registration.tail;
      }));
    },
    add(response, canRead) {
      responses.set(response, { canRead, tail: Promise.resolve(), pending: 0 });
    },
    delete(response) {
      responses.delete(response);
    },
    broadcast(message) {
      for (const response of responses.keys()) {
        try {
          response.write(message);
        } catch {
          responses.delete(response);
        }
      }
    },
    closeAll() {
      for (const response of responses.keys()) {
        try {
          response.end();
        } catch {
          // One broken stream must not prevent the rest from closing.
        }
      }
      responses.clear();
    },
  };
}

/** Server-wide owner for responses whose handler returned without ending them. */
export interface DaemonDetachedResponseRegistry {
  readonly size: number;
  track(response: ServerResponse): void;
  closeAll(): void;
}

export function createDaemonDetachedResponseRegistry(): DaemonDetachedResponseRegistry {
  const responses = new Set<ServerResponse>();
  return {
    get size() {
      return responses.size;
    },
    track(response) {
      if (response.writableEnded || response.destroyed || responses.has(response)) return;
      responses.add(response);
      const release = () => responses.delete(response);
      response.once('finish', release);
      response.once('close', release);
    },
    closeAll() {
      for (const response of responses) {
        try {
          response.end();
        } catch {
          // One broken detached response must not prevent the rest from closing.
        }
      }
      responses.clear();
    },
  };
}

/**
 * Close permanent HTTP streams first, then stop admission and wait for the
 * server's finite callbacks to drain while their dependencies are still live.
 */
export function closeDaemonHttpServer(
  server: Pick<Server, 'close'>,
  detachedResponses: DaemonDetachedResponseRegistry,
): Promise<void> {
  detachedResponses.closeAll();
  return new Promise<void>((resolve, reject) => {
    server.close((error?: Error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}
