// @vitest-environment happy-dom

import React, { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { createRoot } from 'react-dom/client';
import { useVerifiedEntityIdentity, type VerifiedEntityIdentity } from '../src/ui/hooks/useVerifiedEntityIdentity.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

it.each([
  ['a known publisher', {}, false],
  ['a publisher that the share only names', { claimed: '"true"^^<http://www.w3.org/2001/XMLSchema#boolean>' }, true],
])('gives the name of %s, and says which it is', async (_name, extra, claimed) => {
  const asked: string[] = [];
  globalThis.fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const { sparql } = JSON.parse(String(init.body)) as { sparql: string };
    asked.push(sparql);
    const bindings = sparql.includes('workspaceOwner') ? [] : [{ op: 'urn:dkg:share:cg:1', publishedAt: '"2026-05-22T10:00:00Z"', agent: 'did:dkg:agent:0x1', ...extra }];
    return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/json' }), json: async () => ({ result: { bindings } }), text: async () => JSON.stringify({ result: { bindings } }) };
  }) as any;
  const container = document.createElement('div');
  const root = createRoot(container);
  let latest: VerifiedEntityIdentity | null = null;
  function Probe() { latest = useVerifiedEntityIdentity('cg', 'urn:e:1'); return null; }
  await act(async () => { root.render(React.createElement(Probe)); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  expect(latest).toMatchObject({ publisherPeerId: 'did:dkg:agent:0x1', publisherClaimed: claimed });
  expect(asked.some((sparql) => sparql.includes('dkg:claimedAuthor ?agent'))).toBe(true);
  await act(async () => { root.unmount(); });
});
