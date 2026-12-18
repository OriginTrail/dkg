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
  type Frame = { id?: string; message: string; settled: () => void };
  type Registration = {
    canRead?: (id: string) => Promise<boolean>;
    frames: Frame[];
    close: () => void;
    heartbeat?: ReturnType<typeof setInterval>;
    releaseDrain?: () => void;
  };
  const responses = new Map<ServerResponse, Registration>();
  function retire(response: ServerResponse, registration: Registration, end = false) {
    if (responses.get(response) !== registration) return;
    responses.delete(response);
    response.off?.('close', registration.close);
    clearInterval(registration.heartbeat);
    registration.releaseDrain?.();
    for (const frame of registration.frames.splice(0)) frame.settled();
    if (end) {
      try { response.end(); } catch { /* already closed */ }
    }
  }
  async function deliver(response: ServerResponse, registration: Registration) {
    const { frames, canRead } = registration;
    while (frames.length) {
      const { id, message, settled } = frames[0]!;
      let allowed = id === undefined;
      if (id !== undefined && canRead) {
        try { allowed = await canRead(id); } catch { allowed = false; }
      }
      if (responses.get(response) !== registration) return;
      if (allowed) {
        try {
          if (response.write(message) === false && responses.get(response) === registration) {
            await new Promise<void>(resolve => {
              const release = () => {
                response.off('drain', release);
                registration.releaseDrain = undefined;
                resolve();
              };
              registration.releaseDrain = release;
              response.once('drain', release);
            });
          }
        } catch { retire(response, registration, true); return; }
      }
      frames.shift();
      settled();
    }
  }
  function enqueue(response: ServerResponse, registration: Registration, message: string, id?: string) {
    if (id !== undefined && !registration.canRead) return;
    if (registration.frames.length >= 128) {
      retire(response, registration, true);
      return;
    }
    return new Promise<void>(settled => {
      const count = registration.frames.push({ id, message, settled });
      if (count === 1) void deliver(response, registration);
    });
  }
  return {
    get size() { return responses.size; },
    async broadcastGraph(id, message) {
      await Promise.all([...responses].map(([response, registration]) => enqueue(response, registration, message, id)));
    },
    add(response, canRead) {
      const existing = responses.get(response);
      if (existing) retire(response, existing);
      const registration: Registration = { canRead, frames: [], close: () => retire(response, registration) };
      responses.set(response, registration);
      response.once?.('close', registration.close);
      registration.heartbeat = setInterval(() => {
        // Application frames already keep the connection alive. Never
        // bypass the ordered queue while waiting for a guard or drain.
        if (!registration.frames.length) void enqueue(response, registration, ': heartbeat\n\n');
      }, 30_000);
      registration.heartbeat.unref?.();
      void enqueue(response, registration, 'event: connected\ndata: {}\n\n');
    },
    delete(response) { responses.get(response)?.close(); },
    broadcast(message) {
      for (const [response, registration] of responses) void enqueue(response, registration, message);
    },
    closeAll() {
      for (const [response, registration] of responses) retire(response, registration, true);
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
