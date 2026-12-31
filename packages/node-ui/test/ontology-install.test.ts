// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@origintrail-official/dkg-core', () => {
  throw new Error('ontologyInstall must use the browser-safe project-ontology subpath');
});

import { installOntology } from '../src/ui/lib/ontologyInstall.js';

type PostedQuad = {
  subject: string;
  predicate: string;
  object: string;
};

type FetchCall = {
  path: string;
  body: any;
};

const IRI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:[^\s<>"{}|\\^`\x00-\x20]+$/;

function isDaemonAcceptedObjectTerm(value: string): boolean {
  const object = value.trim();
  return object.startsWith('"') || IRI_SCHEME_RE.test(object);
}

describe('installOntology', () => {
  let originalFetch: typeof globalThis.fetch | undefined;
  let calls: FetchCall[];
  let failAtomicShare: boolean;
  let discardAnswer: { status: number; body: Record<string, string> } | undefined;
  let reopenAnswer: { status: number; body: Record<string, string> } | Error | undefined;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    calls = [];
    failAtomicShare = false;
    discardAnswer = undefined;
    reopenAnswer = undefined;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      calls.push({ path, body });

      if (path.endsWith('/wm/discard') && discardAnswer) {
        return new Response(JSON.stringify(discardAnswer.body), { status: discardAnswer.status });
      }

      if (path.endsWith('/wm/pull-from') && reopenAnswer) {
        if (reopenAnswer instanceof Error) throw reopenAnswer;
        return new Response(JSON.stringify(reopenAnswer.body), { status: reopenAnswer.status });
      }

      if (path.endsWith('/wm/write')) {
        const badIndex = (body.quads as PostedQuad[]).findIndex((quad) =>
          !isDaemonAcceptedObjectTerm(quad.object),
        );
        if (badIndex !== -1) {
          return new Response(JSON.stringify({
            error: `Invalid "quads[${badIndex}].object": RDF object must be a quoted literal term or absolute IRI`,
          }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          });
        }
      }

      if (path.endsWith('/swm/share')) {
        if ('entities' in body || 'skipSeal' in body) {
          return new Response(JSON.stringify({
            code: 'KA_ATOMIC_SHARE_REQUIRED',
            error: 'Knowledge Assets are shared atomically',
          }), { status: 409, headers: { 'Content-Type': 'application/json' } });
        }
        if (failAtomicShare) {
          return new Response(JSON.stringify({ error: 'peer delivery failed', recoveryState: 'pending' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({
          swmShared: true,
          promotedCount: 21,
          sealed: true,
          publishReady: true,
          shareOperationId: 'ontology-share-1',
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof globalThis.fetch;
  });

  afterEach(() => {
    if (originalFetch) globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('writes PKM ontology quads using raw IRI object terms accepted by the daemon', async () => {
    const contextGraphId = '0x00000000000000000000000000000000000000a1/dmaast-documentation';

    await expect(installOntology(contextGraphId, 'pkm')).resolves.toMatchObject({
      ontologyUri: `urn:dkg:project:${contextGraphId}:ontology`,
      guideUri: `urn:dkg:project:${contextGraphId}:ontology:agent-guide`,
      tripleCount: 21,
    });

    const writeCall = calls.find((call) => call.path.endsWith('/wm/write'));
    expect(writeCall).toBeTruthy();
    const writtenObjects = (writeCall!.body.quads as PostedQuad[]).map((quad) => quad.object);

    expect(writtenObjects).toContain('http://www.w3.org/2002/07/owl#Ontology');
    expect(writtenObjects).toContain('http://www.w3.org/ns/prov#Entity');
    expect(writtenObjects).toContain(`urn:dkg:project:${contextGraphId}:ontology:agent-guide`);
    expect(writtenObjects).toContain('http://schema.org/DigitalDocument');
    expect(writtenObjects).toContain(`urn:dkg:project:${contextGraphId}:ontology`);
    expect(writtenObjects).not.toEqual(expect.arrayContaining([
      expect.stringMatching(/^<[^>]+>$/),
    ]));

    const shareCall = calls.find((call) => call.path.endsWith('/swm/share'));
    expect(shareCall?.body).toEqual({ contextGraphId, subGraphName: 'meta' });
    expect(shareCall?.body).not.toHaveProperty('entities');
  });

  it('goes on when there is nothing to discard, and writes nothing when the discard is refused', async () => {
    discardAnswer = { status: 404, body: { code: 'KA_NOT_FOUND', error: 'Knowledge Asset "project-ontology" was not found' } };
    await expect(installOntology('team-cg', 'pkm')).resolves.toMatchObject({ tripleCount: 21 });
    calls.length = 0;
    discardAnswer = { status: 409, body: { code: 'LEGACY_KA_READ_ONLY', error: 'Legacy root-scoped Knowledge Assets are read-only' } };
    await expect(installOntology('team-cg', 'pkm')).rejects.toThrow('read-only');
    expect(calls.map((call) => call.path)).toEqual(['/api/sub-graph/create', '/api/knowledge-assets/project-ontology/wm/discard']);
  });

  const noDraft = { status: 409, body: { code: 'KA_WM_LIFECYCLE_REQUIRED', error: 'not an active Working Memory draft; reopen it' } };

  it.each(['UNSEALED_PULL_FROM_BLOCKED', 'PULL_FROM_EMPTY_SOURCE'])('writes a new draft when the reopen answers %s: there is no shared version', async (code) => {
    discardAnswer = noDraft;
    reopenAnswer = { status: 409, body: { code, error: 'nothing to reopen' } };
    await expect(installOntology('team-cg', 'pkm')).resolves.toMatchObject({ tripleCount: 21 });
    expect(calls.map((call) => call.path.split('/').slice(-2).join('/'))).toEqual(['sub-graph/create', 'wm/discard', 'wm/pull-from', 'wm/write', 'swm/share']);
  });

  it.each([
    ['a busy node', { status: 503, body: { code: 'STORE_BUSY', error: 'The store is busy' } }, 'The store is busy'],
    ['a missing permission', { status: 403, body: { error: 'Not allowed to write' } }, 'Not allowed to write'],
    ['a share that is not finished', { status: 409, body: { code: 'KA_PROMOTE_RECOVERY_REQUIRED', error: 'an unfinished promote' } }, 'an unfinished promote'],
    ['a lost connection', new TypeError('Failed to fetch'), 'Failed to fetch'],
  ])('stops with the error when the reopen fails because of %s', async (_what, answer, message) => {
    discardAnswer = noDraft;
    reopenAnswer = answer;
    await expect(installOntology('team-cg', 'pkm')).rejects.toThrow(message);
    expect(calls.at(-1)!.path).toContain('/wm/pull-from');
  });

  it('propagates atomic share failure instead of reporting a local-only install as successful', async () => {
    failAtomicShare = true;
    await expect(installOntology('team-cg', 'pkm')).rejects.toMatchObject({
      message: 'peer delivery failed', status: 503, body: { error: 'peer delivery failed', recoveryState: 'pending' },
    });
    expect(calls.some((call) => call.path.endsWith('/swm/share'))).toBe(true);
  });
});
