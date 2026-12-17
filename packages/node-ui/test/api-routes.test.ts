import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DashboardDB } from '../src/db.js';
import { makeHarness } from './node-ui-http-harness.js';

let harness: ReturnType<typeof makeHarness>;
let baseUrl: string;

beforeAll(async () => {
  harness = makeHarness();
  const port = await harness.listen();
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await harness.close();
});

/** Handler tail for a caller that holds node-level admin scope. */
function nodeAdminArgs(db: unknown, staticDir = '.') {
  return [
    db, staticDir, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, true,
  ] as any;
}

/** Handler tail with a chat memory manager, for a caller that holds node-level admin scope. */
function memoryAdminArgs(memoryManager: unknown) {
  return [
    {}, '.', undefined, undefined, undefined, memoryManager, undefined,
    undefined, undefined, undefined, undefined, true,
  ] as any;
}

/** Stable test double that records calls; not a vi.fn so we can read from it directly. */
function recorder<T>(impl: (...args: any[]) => T | Promise<T>) {
  const calls: any[][] = [];
  const fn = async (...args: any[]) => {
    calls.push(args);
    return impl(...args);
  };
  return { fn, calls };
}

describe('handleNodeUIRequest Stage 5 memory/publication routes', () => {
  it('returns session graph delta for valid session/turn parameters', async () => {
    const delta = recorder(() => ({
      mode: 'delta',
      sessionId: 'session-1',
      turnId: 'turn-2',
      watermark: {
        baseTurnId: 'turn-1',
        previousTurnId: 'turn-1',
        appliedTurnId: 'turn-2',
        latestTurnId: 'turn-2',
        turnIndex: 2,
        turnCount: 2,
      },
      triples: [{ subject: 's', predicate: 'p', object: 'o' }],
    }));
    harness.setArgs(memoryAdminArgs({ getSessionGraphDelta: delta.fn }));

    const res = await fetch(
      `${baseUrl}/api/memory/sessions/session-1/graph-delta?turnId=turn-2&baseTurnId=turn-1`,
    );

    expect(res.status).toBe(200);
    expect(delta.calls[0]).toEqual(['session-1', 'turn-2', { baseTurnId: 'turn-1' }]);
    const body = await res.json();
    expect(body).toMatchObject({ mode: 'delta', turnId: 'turn-2' });
  });

  it('returns 400 for invalid turn id in graph-delta route', async () => {
    const delta = recorder(() => undefined);
    harness.setArgs(memoryAdminArgs({ getSessionGraphDelta: delta.fn }));

    const res = await fetch(`${baseUrl}/api/memory/sessions/session-1/graph-delta?turnId=bad/turn`);

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toMatchObject({ error: 'Missing or invalid "turnId"' });
    expect(delta.calls).toHaveLength(0);
  });

  it('returns 400 for invalid baseTurnId in graph-delta route', async () => {
    const delta = recorder(() => undefined);
    harness.setArgs(memoryAdminArgs({ getSessionGraphDelta: delta.fn }));

    const res = await fetch(
      `${baseUrl}/api/memory/sessions/session-1/graph-delta?turnId=turn-2&baseTurnId=bad/base`,
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toMatchObject({ error: 'Invalid "baseTurnId" format' });
    expect(delta.calls).toHaveLength(0);
  });

  it('passes session history limit and descending ordering through to memoryManager.getSession() without reordering the backend result', async () => {
    const session = recorder(() => ({
      session: 'session-1',
      messages: [
        {
          uri: 'urn:dkg:chat:msg:agent-2',
          author: 'agent',
          text: 'newest',
          ts: '2026-04-14T08:00:01Z',
        },
        {
          uri: 'urn:dkg:chat:msg:user-1',
          author: 'user',
          text: 'older',
          ts: '2026-04-14T08:00:00Z',
          failureReason: 'timeout',
        },
      ],
    }));
    harness.setArgs(memoryAdminArgs({ getSession: session.fn }));

    const res = await fetch(`${baseUrl}/api/memory/sessions/session-1?limit=25&order=desc`);

    expect(res.status).toBe(200);
    expect(session.calls[0]).toEqual(['session-1', { limit: 25, order: 'desc' }]);
    const body = await res.json();
    expect(body).toMatchObject({
      session: 'session-1',
      messages: [
        { uri: 'urn:dkg:chat:msg:agent-2', text: 'newest' },
        { uri: 'urn:dkg:chat:msg:user-1', failureReason: 'timeout' },
      ],
    });
  });

  it('returns 400 for invalid session query parameters', async () => {
    const session = recorder(() => undefined);
    harness.setArgs(memoryAdminArgs({ getSession: session.fn }));

    const invalidPaths = [
      '/api/memory/sessions/session-1?limit=0',
      '/api/memory/sessions/session-1?limit=25xyz',
      '/api/memory/sessions/session-1?order=sideways',
    ];

    for (const path of invalidPaths) {
      const res = await fetch(`${baseUrl}${path}`);
      expect(res.status).toBe(400);
    }

    expect(session.calls).toHaveLength(0);
  });

  // Codex Bug B38: the session-publication routes are no-ops in v1
  // because chat turns now live in Working Memory assertions rather
  // than in shared memory — the old SWM-based publication flow has
  // nothing to read. The routes short-circuit to HTTP 501 with a
  // stable error code and a pointer at the v2 follow-up; chat-memory
  // manager methods are never invoked. See api.ts for the handler
  // and chat-memory.ts:1218-1224 for the TODO that tracks the v2
  // promotion-based reimplementation.

  it('returns 501 Not Implemented for GET /api/memory/sessions/:id/publication (Codex B38)', async () => {
    const status = recorder(() => undefined);
    const publish = recorder(() => undefined);
    harness.setArgs(memoryAdminArgs({ getSessionPublicationStatus: status.fn, publishSession: publish.fn }));

    const res = await fetch(`${baseUrl}/api/memory/sessions/session-1/publication`);

    expect(res.status).toBe(501);
    const body = await res.json();
    expect(body).toMatchObject({
      error: 'Session publication is not implemented in v1',
      errorCode: 'session_publication_not_implemented_v1',
    });
    expect(body.reason).toMatch(/Working Memory assertions|chat-turns/i);
    expect(status.calls).toHaveLength(0);
  });

  it('returns 501 Not Implemented for POST /api/memory/sessions/:id/publish (Codex B38)', async () => {
    const status = recorder(() => undefined);
    const publish = recorder(() => undefined);
    harness.setArgs(memoryAdminArgs({ getSessionPublicationStatus: status.fn, publishSession: publish.fn }));

    const res = await fetch(`${baseUrl}/api/memory/sessions/session-1/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        rootEntities: ['urn:dkg:chat:msg:m-1'],
        clearAfter: true,
      }),
    });

    expect(res.status).toBe(501);
    const body = await res.json();
    expect(body).toMatchObject({
      error: 'Session publication is not implemented in v1',
      errorCode: 'session_publication_not_implemented_v1',
    });
    expect(body.reason).toMatch(/Working Memory assertions|chat-turns/i);
    expect(publish.calls).toHaveLength(0);
  });

  // Codex Bug B52: the legacy `/api/memory/import` endpoint was retired
  // in the openclaw-dkg-primary-memory workstream. Rather than let
  // external callers fall through to the generic 404 (wire-level
  // contract break with no migration signal), the route serves a 410
  // Gone stub that names the two replacements — the adapter's
  // `dkg_memory_import` tool and the daemon's
  // `POST /api/knowledge-assets/:name/wm/write` direct route. Mirrors the
  // B38 pattern for the session-publication routes above.
  it('returns 410 Gone for POST /api/memory/import with migration pointers (Codex B52)', async () => {
    harness.setArgs([
      {} as any, '.', undefined, undefined, undefined,
      undefined, undefined,
    ] as any);

    const res = await fetch(`${baseUrl}/api/memory/import`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'anything', source: 'claude' }),
    });

    expect(res.status).toBe(410);
    const body = await res.json();
    expect(body).toMatchObject({
      error: 'POST /api/memory/import is retired in v1',
      errorCode: 'memory_import_endpoint_retired_v1',
    });
    expect(body.reason).toMatch(/LLM API keys|sidecar graph/i);
    expect(Array.isArray(body.replacements)).toBe(true);
    // Codex B64: the 410 migration pointer must list BOTH the create step
    // and the write step so callers bootstrapping a fresh project CG
    // don't hit a failing first write. The retired `dkg_memory_import`
    // adapter-tool replacement was dropped along with the tool itself
    // (eccbe19d) — non-OpenClaw callers now go directly through the two
    // daemon HTTP routes below.
    expect(body.replacements.length).toBeGreaterThanOrEqual(2);
    const replacementPaths = body.replacements.map((r: any) => r.path ?? r.name ?? '');
    expect(replacementPaths.join(' ')).toMatch(/\/api\/knowledge-assets(?:\s|$)/);
    expect(replacementPaths.join(' ')).toMatch(/\/api\/knowledge-assets\/:name\/wm\/write/);
    const allNames = body.replacements.map((r: any) => r.name ?? '').join(' ');
    expect(allNames).not.toMatch(/dkg_memory_import/);
  });
});

// --- /api/logs compatibility route ---

describe('handleNodeUIRequest /api/logs', () => {
  it('delegates to the DB-backed compatibility search surface', async () => {
    const calls: any[] = [];
    harness.setArgs(nodeAdminArgs({
      searchLogs: (opts: any) => {
        calls.push(opts);
        return {
          total: 1,
          logs: [{ ts: 1234, level: 'info', module: 'Publisher', message: 'publish completed' }],
        };
      },
    }));

    const res = await fetch(`${baseUrl}/api/logs?q=publish&level=info&module=Publisher&limit=5&offset=2`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total).toBe(1);
    expect(body.logs[0].message).toBe('publish completed');
    expect(calls[0]).toMatchObject({
      q: 'publish',
      level: 'info',
      module: 'Publisher',
      limit: 5,
      offset: 2,
    });
  });
});

// --- /api/node-log tail behavior ---

describe('handleNodeUIRequest /api/node-log', () => {
  let tmpDir: string;

  afterEach(() => {
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeFakeDb(dataDir: string) {
    return { dataDir } as any;
  }

  it('returns the last N lines from daemon.log', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dkg-log-test-'));
    const lines = Array.from({ length: 20 }, (_, i) => `log line ${i + 1}`);
    writeFileSync(join(tmpDir, 'daemon.log'), lines.join('\n') + '\n');

    harness.setArgs(nodeAdminArgs(makeFakeDb(tmpDir)));

    const res = await fetch(`${baseUrl}/api/node-log?lines=5`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const nonEmpty = body.lines.filter((l: string) => l.length > 0);
    expect(nonEmpty.length).toBeLessThanOrEqual(5);
    expect(nonEmpty[nonEmpty.length - 1]).toBe('log line 20');
  });

  it('defaults to 500 lines when lines param is missing', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dkg-log-test-'));
    const lines = Array.from({ length: 10 }, (_, i) => `line ${i}`);
    writeFileSync(join(tmpDir, 'daemon.log'), lines.join('\n') + '\n');

    harness.setArgs(nodeAdminArgs(makeFakeDb(tmpDir)));

    const res = await fetch(`${baseUrl}/api/node-log`);
    const body = await res.json();
    expect(body.lines.length).toBeGreaterThan(0);
    expect(body.lines.length).toBeLessThanOrEqual(500);
  });

  it('clamps negative/invalid lines to 500 (returns valid response)', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dkg-log-test-'));
    writeFileSync(join(tmpDir, 'daemon.log'), 'single line\n');

    harness.setArgs(nodeAdminArgs(makeFakeDb(tmpDir)));

    const res = await fetch(`${baseUrl}/api/node-log?lines=-10`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.lines).toBeDefined();
  });

  it('clamps lines > 5000 to 5000', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dkg-log-test-'));
    const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`);
    writeFileSync(join(tmpDir, 'daemon.log'), lines.join('\n') + '\n');

    harness.setArgs(nodeAdminArgs(makeFakeDb(tmpDir)));

    const res = await fetch(`${baseUrl}/api/node-log?lines=99999`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.lines.length).toBeGreaterThan(0);
  });

  it('filters lines by search query', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dkg-log-test-'));
    const content = [
      'INFO publish started',
      'DEBUG heartbeat',
      'INFO publish completed',
      'ERROR timeout',
    ].join('\n') + '\n';
    writeFileSync(join(tmpDir, 'daemon.log'), content);

    harness.setArgs(nodeAdminArgs(makeFakeDb(tmpDir)));

    const res = await fetch(`${baseUrl}/api/node-log?q=publish`);
    const body = await res.json();
    expect(body.lines.every((l: string) => l.toLowerCase().includes('publish'))).toBe(true);
    expect(body.lines).toHaveLength(2);
  });

  it('returns empty lines when daemon.log does not exist', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'dkg-log-test-'));

    harness.setArgs(nodeAdminArgs(makeFakeDb(tmpDir)));

    const res = await fetch(`${baseUrl}/api/node-log`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.lines).toEqual([]);
    expect(body.totalSize).toBe(0);
  });
});

// --- Node-wide settings changes and log reads require node-admin scope ---

describe('handleNodeUIRequest node-admin scope', () => {
  function scopedArgs(opts: {
    admin?: boolean;
    db?: unknown;
    llm?: unknown;
    telemetry?: unknown;
    memory?: unknown;
  }) {
    const tail: unknown[] = [
      opts.db ?? {}, '.', undefined, undefined, undefined, opts.memory, opts.llm, opts.telemetry,
      undefined, undefined, undefined,
    ];
    if (opts.admin !== undefined) tail.push(opts.admin);
    return tail as any;
  }

  function recordingDb() {
    const calls: string[] = [];
    let retentionDays = 7;
    const db = {
      dataDir: '/nonexistent-dkg-test-dir',
      searchLogs: () => { calls.push('searchLogs'); return { total: 0, logs: [] }; },
      getRetentionDays: () => retentionDays,
      setRetentionDays: (days: number) => { calls.push(`setRetentionDays:${days}`); retentionDays = days; },
      prune: async () => { calls.push('prune'); },
    };
    return { db, calls };
  }

  const telemetrySettings = (calls: string[]) => ({
    getTelemetryEnabled: () => false,
    setTelemetryEnabled: async (enabled: boolean) => { calls.push(`setTelemetryEnabled:${enabled}`); return { ok: true }; },
  });
  const llmSettings = (calls: string[]) => ({
    getLlm: () => ({ apiKey: 'existing-key', model: 'm', baseURL: 'https://llm.example/v1' }),
    setLlm: async () => { calls.push('setLlm'); },
  });

  const put = (path: string, body: unknown) => fetch(`${baseUrl}${path}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  it.each([false, undefined])('rejects node log reads without node-admin scope (flag %s)', async (admin) => {
    const { db, calls } = recordingDb();
    harness.setArgs(scopedArgs({ admin, db }));

    for (const path of ['/api/logs?q=x', '/api/node-log?lines=5']) {
      const res = await fetch(`${baseUrl}${path}`);
      expect(res.status, path).toBe(403);
      expect((await res.json()).error).toMatch(/requires a node-level admin token/);
    }
    expect(calls).toEqual([]);
  });

  /** A chat memory manager that records which of its reads ran. */
  function recordingMemory() {
    const calls: string[] = [];
    const memory = {
      getRecentChats: async (limit: number) => {
        calls.push(`getRecentChats:${limit}`);
        return [{ session: 'session-1', messages: [] }];
      },
      getSession: async (sessionId: string) => {
        calls.push(`getSession:${sessionId}`);
        return { session: sessionId, messages: [] };
      },
      getSessionGraphDelta: async (sessionId: string, turnId: string) => {
        calls.push(`getSessionGraphDelta:${sessionId}:${turnId}`);
        return { mode: 'full_refresh_required', reason: 'session_empty', sessionId, turnId, triples: [] };
      },
    };
    return { memory, calls };
  }

  it.each([false, undefined])('rejects chat session routes without node-admin scope (flag %s)', async (admin) => {
    const { memory, calls } = recordingMemory();
    harness.setArgs(scopedArgs({ admin, memory }));

    const routes: Array<[method: string, path: string, action: string]> = [
      ['GET', '/api/memory/sessions', 'read chat sessions'],
      ['GET', '/api/memory/sessions/session-1', 'read chat sessions'],
      ['GET', '/api/memory/sessions/session-1/graph-delta?turnId=turn-1', 'read chat sessions'],
      ['GET', '/api/memory/sessions/session-1/publication', 'read chat sessions'],
      ['POST', '/api/memory/sessions/session-1/publish', 'publish chat sessions'],
      // Refused before the session id and the query are checked.
      ['GET', '/api/memory/sessions/bad%2Fid?limit=0', 'read chat sessions'],
    ];
    const answers: unknown[] = [];
    for (const [method, path] of routes) {
      const res = await fetch(`${baseUrl}${path}`, { method });
      answers.push({ route: `${method} ${path}`, status: res.status, error: (await res.json()).error });
    }
    expect(answers).toEqual(routes.map(([method, path, action]) => ({
      route: `${method} ${path}`,
      status: 403,
      error: expect.stringMatching(
        new RegExp(`requires a node-level admin token; agent-scoped tokens cannot ${action}\\.$`),
      ),
    })));
    expect(calls).toEqual([]);
  });

  it('serves chat session reads to node-admin callers', async () => {
    const { memory, calls } = recordingMemory();
    harness.setArgs(scopedArgs({ admin: true, memory }));

    const list = await fetch(`${baseUrl}/api/memory/sessions?limit=5`);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ sessions: [{ session: 'session-1', messages: [] }] });
    const session = await fetch(`${baseUrl}/api/memory/sessions/session-1`);
    expect(session.status).toBe(200);
    expect(await session.json()).toEqual({ session: 'session-1', messages: [] });
    const delta = await fetch(`${baseUrl}/api/memory/sessions/session-1/graph-delta?turnId=turn-1`);
    expect(delta.status).toBe(200);
    expect(await delta.json()).toMatchObject({ mode: 'full_refresh_required', turnId: 'turn-1' });
    expect(calls).toEqual([
      'getRecentChats:5',
      'getSession:session-1',
      'getSessionGraphDelta:session-1:turn-1',
    ]);
  });

  it('rejects node settings changes without node-admin scope and leaves them unchanged', async () => {
    const { db, calls } = recordingDb();
    harness.setArgs(scopedArgs({
      admin: false,
      db,
      llm: llmSettings(calls),
      telemetry: telemetrySettings(calls),
    }));

    const retention = await put('/api/settings/retention', { retentionDays: 30 });
    const telemetry = await put('/api/settings/telemetry', { enabled: true });
    const llm = await put('/api/settings/llm', { baseURL: 'https://other.example/v1' });

    for (const res of [retention, telemetry, llm]) {
      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/agent-scoped tokens cannot change node settings/);
    }
    expect(calls).toEqual([]);
  });

  it('keeps settings reads open to any authenticated caller', async () => {
    const { db } = recordingDb();
    harness.setArgs(scopedArgs({ admin: false, db, telemetry: telemetrySettings([]) }));

    const res = await fetch(`${baseUrl}/api/settings/retention`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ retentionDays: 7 });
  });

  it('replies to a retention change before the prune ends, and a failed prune is no unhandled rejection', async () => {
    const { db, calls } = recordingDb();
    let failPrune: (error: Error) => void = () => {};
    db.prune = () => {
      calls.push('prune');
      return new Promise<void>((_resolve, reject) => { failPrune = reject; });
    };
    harness.setArgs(scopedArgs({ admin: true, db }));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    let waited: ReturnType<typeof setTimeout> | undefined;
    try {
      const reply = await Promise.race([
        put('/api/settings/retention', { retentionDays: 30 }),
        new Promise<'no reply while the prune runs'>((resolve) => {
          waited = setTimeout(() => resolve('no reply while the prune runs'), 2_000);
        }),
      ]);
      expect(reply).toBeInstanceOf(Response);
      const res = reply as Response;
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, retentionDays: 30 });
      expect(calls).toEqual(['setRetentionDays:30', 'prune']);

      failPrune(new Error('disk I/O error'));
      // Node reports an unhandled rejection after the turn it happened in.
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      clearTimeout(waited);
      failPrune(new Error('test ended'));
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('serves node-admin callers as before', async () => {
    const { db, calls } = recordingDb();
    harness.setArgs(scopedArgs({
      admin: true,
      db,
      llm: llmSettings(calls),
      telemetry: telemetrySettings(calls),
    }));

    expect((await fetch(`${baseUrl}/api/logs`)).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/node-log`)).status).toBe(200);
    expect((await put('/api/settings/retention', { retentionDays: 30 })).status).toBe(200);
    expect((await put('/api/settings/retention', { retentionDays: 0 })).status).toBe(400);
    expect((await put('/api/settings/telemetry', { enabled: true })).status).toBe(200);
    expect((await put('/api/settings/llm', { model: 'next' })).status).toBe(200);
    expect(calls).toEqual([
      'searchLogs',
      'setRetentionDays:30',
      'prune',
      'setTelemetryEnabled:true',
      'setLlm',
    ]);
  });
});

describe('handleNodeUIRequest CORS origin handling', () => {
  it('omits Access-Control-Allow-Origin when corsOrigin is undefined', async () => {
    const fakeDb = { getMetrics: () => [], getErrorHotspots: () => [], getLatestSnapshot: () => ({}) } as any;
    harness.setArgs([
      fakeDb, '.', undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    ] as any);

    const res = await fetch(`${baseUrl}/api/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('sets Access-Control-Allow-Origin when corsOrigin is provided', async () => {
    const fakeDb = { getMetrics: () => [], getErrorHotspots: () => [], getLatestSnapshot: () => ({}) } as any;
    harness.setArgs([
      fakeDb, '.', undefined, undefined, undefined, undefined, undefined, undefined, 'https://example.com',
    ] as any);

    const res = await fetch(`${baseUrl}/api/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('https://example.com');
  });

  it('omits Access-Control-Allow-Origin when corsOrigin is explicitly null (rejected origin)', async () => {
    const fakeDb = { getMetrics: () => [], getErrorHotspots: () => [], getLatestSnapshot: () => ({}) } as any;
    harness.setArgs([
      fakeDb, '.', undefined, undefined, undefined, undefined, undefined, undefined, null,
    ] as any);

    const res = await fetch(`${baseUrl}/api/metrics`);
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });
});

describe('handleNodeUIRequest /api/metrics snapshot-first behaviour (#1066 Item 1)', () => {
  it('serves the latest snapshot without live-collecting when a snapshot exists', async () => {
    let collectCalls = 0;
    const fakeDb = {
      getMetrics: () => [], getErrorHotspots: () => [],
      getLatestSnapshot: () => ({ ts: 123, total_triples: 42, peer_count: 3 }),
    } as any;
    const fakeCollector = { collect: async () => { collectCalls++; return { ts: 999 }; } } as any;
    harness.setArgs([
      fakeDb, '.', undefined, fakeCollector, undefined, undefined, undefined, undefined, undefined,
    ] as any);

    const res = await fetch(`${baseUrl}/api/metrics`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total_triples).toBe(42);
    expect(body.ts).toBe(123);
    // No per-request full-store scan — the periodic collector is the only scanner.
    expect(collectCalls).toBe(0);
  });

  it('cold start: falls back to a single live collect when no snapshot exists yet', async () => {
    let collectCalls = 0;
    const fakeDb = {
      getMetrics: () => [], getErrorHotspots: () => [],
      getLatestSnapshot: () => undefined,
    } as any;
    const fakeCollector = { collect: async () => { collectCalls++; return { ts: 999, total_triples: 7 }; } } as any;
    harness.setArgs([
      fakeDb, '.', undefined, fakeCollector, undefined, undefined, undefined, undefined, undefined,
    ] as any);

    const res = await fetch(`${baseUrl}/api/metrics`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.total_triples).toBe(7);
    expect(collectCalls).toBe(1);
  });
});

describe('handleNodeUIRequest metrics-consumer presence wiring (#1066 Item 1)', () => {
  // markMetricsConsumer is the 11th positional arg (after relayStatsProvider).
  // This proves the runtime wiring: a served metric route marks the presence
  // object the collector consults; other routes do not. Because the daemon
  // calls handleNodeUIRequest only after rate-limit/admission/auth accept the
  // request, marking here is inherently post-auth (a rejected request never
  // reaches this handler, so it cannot open the store-metrics gate).
  const fakeDb = () => ({
    getMetrics: () => [], getErrorHotspots: () => [],
    getLatestSnapshot: () => ({ ts: 1, total_triples: 1 }),
    getSnapshotHistory: () => [],
  } as any);

  it('GET /api/metrics marks a metrics consumer', async () => {
    let marks = 0;
    harness.setArgs([
      fakeDb(), '.', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      () => { marks++; },
    ] as any);
    const res = await fetch(`${baseUrl}/api/metrics`);
    expect(res.status).toBe(200);
    expect(marks).toBe(1);
  });

  it('GET /api/metrics/history marks a metrics consumer', async () => {
    let marks = 0;
    harness.setArgs([
      fakeDb(), '.', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      () => { marks++; },
    ] as any);
    const res = await fetch(`${baseUrl}/api/metrics/history`);
    expect(res.status).toBe(200);
    expect(marks).toBe(1);
  });

  it('a non-metrics route does NOT mark a metrics consumer', async () => {
    let marks = 0;
    harness.setArgs([
      fakeDb(), '.', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      () => { marks++; },
    ] as any);
    // /api/relay/stats is handled here (404 without a relay provider) but is
    // not a metric route, so it must not open the gate.
    const res = await fetch(`${baseUrl}/api/relay/stats`);
    expect(res.status).toBe(404);
    expect(marks).toBe(0);
  });
});

describe('handleNodeUIRequest replication routes (Phase F)', () => {
  let db: DashboardDB;
  let dir: string;
  const now = Date.now();

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'dkg-repl-api-'));
    db = new DashboardDB({ dataDir: dir });
    db.upsertContextGraphSubscription({
      context_graph_id: 'mfacts', name: 'Monday Fun Facts', subscribed: 1, synced: 1,
      on_chain_id: '7', last_reconciled_ordinal: 2, sync_scoped: 1, updated_at: now,
    });
    db.insertReplicationEvent({ ts: now - 6000, context_graph_id: 'mfacts', on_chain_cg_id: '7', action: 'fetch', ual: 'urn:ka:1', ordinal: 1 });
    db.insertReplicationEvent({ ts: now - 3000, context_graph_id: 'mfacts', on_chain_cg_id: '7', action: 'promote', ual: 'urn:ka:1', ordinal: 1 });
    db.insertReplicationEvent({ ts: now - 2000, context_graph_id: 'mfacts', on_chain_cg_id: '7', action: 'cursor-advance', from_watermark: 1, to_watermark: 2, head: 4 });
  });

  afterAll(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const args = () => [db as any, '.', undefined, undefined, undefined, undefined, undefined, undefined, undefined] as any;

  it('GET /api/replication/summary returns KPIs', async () => {
    harness.setArgs(args());
    const res = await fetch(`${baseUrl}/api/replication/summary`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.promotes).toBe(1);
    expect(body.fetches).toBe(1);
    expect(body.latencyP50Ms).toBe(3000);
  });

  it('GET /api/replication/per-cg returns rows', async () => {
    harness.setArgs(args());
    const res = await fetch(`${baseUrl}/api/replication/per-cg`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.rows[0].context_graph_id).toBe('mfacts');
    expect(body.rows[0].last_watermark).toBe(2);
  });

  it('GET /api/replication/cursors joins subscription watermark with head', async () => {
    harness.setArgs(args());
    const res = await fetch(`${baseUrl}/api/replication/cursors`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const c = body.cursors.find((r: any) => r.context_graph_id === 'mfacts');
    expect(c.last_reconciled_ordinal).toBe(2);
    expect(c.last_head).toBe(4);
  });

  it('GET /api/replication/timeline buckets events', async () => {
    harness.setArgs(args());
    const res = await fetch(`${baseUrl}/api/replication/timeline?bucketMs=60000`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.buckets.reduce((s: number, b: any) => s + b.total, 0)).toBe(3);
  });

  it('GET /api/replication/events requires cg and returns the stream', async () => {
    harness.setArgs(args());
    const missing = await fetch(`${baseUrl}/api/replication/events`);
    expect(missing.status).toBe(400);

    const res = await fetch(`${baseUrl}/api/replication/events?cg=mfacts`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.events.length).toBe(3);
    expect(body.events[0].action).toBe('cursor-advance'); // newest first
  });

  it('GET /api/replication/summary accepts a unit-suffixed period (e.g. 24h)', async () => {
    harness.setArgs(args());
    // Raw parseInt('24h') === 24 (24ms window → excludes everything). parsePeriodMs
    // must read this as 24 hours so the recent events stay in range.
    const res = await fetch(`${baseUrl}/api/replication/summary?periodMs=24h`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.promotes).toBe(1);
    expect(body.fetches).toBe(1);
  });

  it('GET /api/replication/events tolerates a non-numeric limit', async () => {
    harness.setArgs(args());
    // ?limit=foo previously bound `LIMIT NaN` and surfaced a SQLite 500.
    const res = await fetch(`${baseUrl}/api/replication/events?cg=mfacts&limit=foo`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.events.length).toBe(3);
  });
});
