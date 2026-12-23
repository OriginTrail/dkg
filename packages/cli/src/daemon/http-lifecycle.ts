import type { MemoryGraphChangedEvent } from './routes/context.js';
import type { Server, ServerResponse } from 'node:http';

import { resolveWithinAbort } from '@origintrail-official/dkg-core';

type GraphGuard = (id: string, signal: AbortSignal, layers?: readonly string[]) => Promise<boolean | 'retry' | 'wm-refresh'>;

type GraphFrame = { id: string; message: string; retryKey: string; layers?: readonly string[]; fallback?: GraphFrame };
function graphFrame(id: string, message: string, layers?: readonly string[]): GraphFrame {
  const selection = layers?.slice().sort();
  return { id, message, layers: selection, retryKey: JSON.stringify([id, selection ?? message]) };
}

export function broadcastMemoryChange(registry: DaemonSseRegistry, event: MemoryGraphChangedEvent) {
  if (!event.contextGraphId) return;
  const timestamp = new Date().toISOString();
  const encode = (data: MemoryGraphChangedEvent) => `event: memory_graph_changed\ndata: ${JSON.stringify({ ...data, timestamp })}\n\n`;
  const layers = event.layers.filter(layer => layer !== 'swm');
  // Only the invalidation is safe outside shared admission. Drop counts,
  // operation details, subgraph identity and sync diagnostics.
  const fallback = layers.length && layers.length < event.layers.length
    ? graphFrame(event.contextGraphId, encode({ contextGraphId: event.contextGraphId, layers, operation: 'refresh' }), layers)
    : undefined;
  registry.broadcastGraph(event.contextGraphId, encode(event), event.layers, fallback);
}

function authorizedGraphMessage(
  id: string, frame: Partial<GraphFrame> & { message: string }, decision: Awaited<ReturnType<GraphGuard>> | null,
): string | undefined {
  if (decision === true) return frame.message;
  if (decision !== 'wm-refresh' || !frame.layers?.includes('wm')) return;
  // A local draft grant covers no peer, operation, counts or other layers.
  const data = { contextGraphId: id, layers: ['wm'], operation: 'refresh', timestamp: new Date().toISOString() };
  return 'event: memory_graph_changed\ndata: ' + JSON.stringify(data) + '\n\n';
}

/** HTTP-layer owner for the daemon's permanent SSE response state. */
export interface DaemonSseRegistry {
  readonly size: number;
  add(response: ServerResponse, canRead?: GraphGuard, credentialValid?: () => boolean): void;
  broadcastGraph(id: string, message: string, layers?: readonly string[], fallback?: GraphFrame): void;
  delete(response: ServerResponse): void;
  broadcast(message: string): void;
  closeAll(): void;
}

export function createDaemonSseRegistry(): DaemonSseRegistry {
  type Frame = { message: string } & Partial<GraphFrame>;
  type Registration = {
    canRead?: GraphGuard;
    credentialValid?: () => boolean;
    lifetime: AbortController;
    frames: Frame[];
    pending: Map<string, Frame>;
    close: () => void;
    checking?: boolean;
    heartbeat?: ReturnType<typeof setInterval>;
  };
  const responses = new Map<ServerResponse, Registration>();
  function retire(response: ServerResponse, registration: Registration, end = false) {
    if (responses.get(response) !== registration) return;
    responses.delete(response);
    registration.lifetime.abort();
    response.off?.('close', registration.close);
    clearInterval(registration.heartbeat);
    registration.frames.length = 0;
    registration.pending.clear();
    if (end) {
      try { response.end(); } catch { /* already closed */ }
    }
  }
  async function deliver(response: ServerResponse, registration: Registration) {
    const { frames, canRead } = registration;
    // Keep fast decisions in FIFO order. Bound time spent behind a burst
    // of retryable checks, including multiple sub-deadline responses.
    let yieldAfter = Date.now() + 1_000;
    while (frames.length) {
      const frame = frames[0]!;
      const { id, retryKey } = frame;
      let message = frame.message;
      let allowed = id === undefined;
      let retryable = false;
      if (id !== undefined && canRead) {
        const { signal } = registration.lifetime;
        // A stalled authority read must not block unrelated frames or
        // heartbeat delivery. An expired check never authorizes a write.
        registration.checking = true;
        const deadline = new AbortController();
        const timer = setTimeout(() => deadline.abort(), 5_000);
        timer.unref?.();
        const guard = AbortSignal.any([signal, deadline.signal]);
        try {
          const decision = await resolveWithinAbort(() => canRead(id, guard, frame.layers), guard).catch(() => false);
          const result = deadline.signal.aborted ? 'retry' : decision;
          retryable = result === 'retry' && (deadline.signal.aborted || Date.now() >= yieldAfter);
          // A VM notification cannot replace a missed SWM refresh for
          // the same graph. Coalesce only equivalent layer selections.
          if (retryKey && !signal.aborted) {
            if (result === 'retry') {
              if (!registration.pending.has(retryKey) && registration.pending.size >= 128) {
                // Reconnect forces a fresh read. Never silently lose a graph refresh.
                retire(response, registration, true);
                return;
              }
              registration.pending.set(retryKey, { ...frame, fallback: undefined });
            } else registration.pending.delete(retryKey);
          }
          const projected = authorizedGraphMessage(id, frame, result);
          allowed = projected !== undefined;
          if (allowed) message = projected!;
        } finally { registration.checking = false; clearTimeout(timer); }
      }
      if (responses.get(response) !== registration) return;
      if (retryable && !allowed) {
        yieldAfter = Date.now() + 1_000;
        // A backlog of slow retries cannot block unrelated traffic. Keep
        // graph order stable and use the same credential and drain checks.
        if (frame.fallback) frames[0] = frame.fallback;
        else frames.shift();
        frames.sort((a, b) => Number(a.id !== undefined) - Number(b.id !== undefined));
        continue;
      }
      if (!allowed && frame.fallback) {
        // Re-enter the queue at this position for a separate graph check.
        frames[0] = frame.fallback;
        continue;
      }
      if (allowed) {
        try {
          if (registration.credentialValid && !registration.credentialValid()) {
            retire(response, registration, true);
            return;
          }
          if (response.write(message) === false && responses.get(response) === registration) {
            await new Promise<void>(resolve => {
              const release = () => {
                response.off('drain', release);
                registration.lifetime.signal.removeEventListener('abort', release);
                resolve();
              };
              registration.lifetime.signal.addEventListener('abort', release, { once: true });
              response.once('drain', release);
            });
          }
        } catch { retire(response, registration, true); return; }
      }
      frames.shift();
    }
  }
  function enqueue(response: ServerResponse, registration: Registration, frame: Frame | string) {
    if (typeof frame !== "string" && frame.id !== undefined && !registration.canRead) return;
    if (registration.frames.length >= 128) {
      retire(response, registration, true);
      return;
    }
    const count = registration.frames.push(typeof frame === 'string' ? { message: frame } : frame);
    if (count === 1) void deliver(response, registration);
  }
  return {
    get size() { return responses.size; },
    broadcastGraph(id, message, layers, fallback) {
      const frame = { ...graphFrame(id, message, layers), fallback };
      for (const [response, registration] of responses) enqueue(response, registration, frame);
    },
    add(response, canRead, credentialValid) {
      const existing = responses.get(response);
      if (existing) retire(response, existing);
      const registration: Registration = { canRead, credentialValid, lifetime: new AbortController(), frames: [], pending: new Map(), close: () => retire(response, registration) };
      responses.set(response, registration);
      response.once?.('close', registration.close);
      registration.heartbeat = setInterval(() => {
        // Traffic replaces a keepalive, but must not starve a deferred
        // refresh. Retry at the tail behind any guard or outstanding drain.
        if (!registration.frames.length || (registration.checking && registration.frames.length < 128
          && registration.frames.every(frame => frame.id !== undefined))) enqueue(response, registration, ': heartbeat\n\n');
        for (const [key, { id, message, layers }] of registration.pending) {
          if (registration.frames.length >= 128 || registration.lifetime.signal.aborted) break;
          registration.pending.delete(key);
          enqueue(response, registration, { message, id, retryKey: key, layers });
        }
      }, 30_000);
      registration.heartbeat.unref?.();
      enqueue(response, registration, 'event: connected\ndata: {}\n\n');
    },
    delete(response) { responses.get(response)?.close(); },
    broadcast(message) {
      for (const [response, registration] of responses) enqueue(response, registration, message);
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
