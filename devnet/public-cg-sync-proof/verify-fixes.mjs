#!/usr/bin/env node
/**
 * End-to-end verification of the two fixes in v10.0.9, on a live devnet.
 *
 * These are verified by BEHAVIOUR, not by reading their diffs — both are bugs
 * whose whole character is "the write succeeds and the peer ends up with the
 * wrong thing", which a unit test on the author side cannot observe.
 *
 *   #1779  Markdown KA visibility after SWM sharing.
 *          Markdown headings import as blank-node section entities, canonicalized
 *          at finalization to urn:dkg:ka-skolem:c14n0. The receiving SWM validator
 *          treated those protocol-generated identifiers as user-authored reserved
 *          terms and rejected ALL content triples, leaving the KA visible on peers
 *          with operation/assertion metadata but EMPTY entities and triples.
 *          => Assert a peer sees the actual content triples, not just metadata.
 *
 *   #1780  Curator VM-publish of a member-shared rootless root.
 *          Defect A: the seal-lookup URI was built from the CURATOR's address while
 *          the member's seal lives at .../assertion/<member>/<name> -> 409
 *          "is not finalized". Defect B: durable sync's integrity filter dropped
 *          dkg:assertionVersion, delivering 13 of 14 seal quads.
 *          => Assert a member shares, and a DIFFERENT agent (the curator) can
 *             VM-publish that member's asset successfully. The member's node learns
 *             of that from the chain, and the member can then share the next
 *             version under the same name and publish it.
 *
 * Usage: ./scripts/devnet.sh start 6 && node devnet/public-cg-sync-proof/verify-fixes.mjs
 * For a devnet elsewhere set DEVNET_DIR and API_PORT_BASE as for devnet.sh.
 */

import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..');
const DEVNET_DIR = process.env.DEVNET_DIR || join(REPO, '.devnet');
const PORT_BASE = Number(process.env.API_PORT_BASE || 9201);
const nodeUrl = (n) => `http://127.0.0.1:${PORT_BASE + n - 1}`;

function adminToken() {
  const p = join(DEVNET_DIR, 'node1', 'auth.token');
  if (!existsSync(p)) throw new Error(`no devnet auth token at ${p}`);
  return readFileSync(p, 'utf-8').split('\n').map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#')).pop();
}

async function api(node, path, { method = 'GET', bearer, body, timeoutMs = 180_000 } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${nodeUrl(node)}${path}`, {
      method, signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = { _raw: text }; }
    return { ok: res.ok, status: res.status, json };
  } finally { clearTimeout(t); }
}

/** POST /api/knowledge-assets/:name/wm/import-file — multipart/form-data. */
async function importFile(node, name, bearer, contextGraphId, fileName, content) {
  const fd = new FormData();
  fd.set('file', new Blob([content], { type: 'text/markdown' }), fileName);
  fd.set('contextGraphId', contextGraphId);
  const res = await fetch(`${nodeUrl(node)}/api/knowledge-assets/${encodeURIComponent(name)}/wm/import-file`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${bearer}` }, // no Content-Type: fetch sets the multipart boundary
    body: fd,
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = { _raw: text.slice(0, 300) }; }
  return { ok: res.ok, status: res.status, json };
}

/** What a node answers for a moment after it learned of a graph, until it has synced it. */
const NOT_READY = ['CONTEXT_GRAPH_NOT_WRITABLE', 'CONTEXT_GRAPH_NOT_FOUND', 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE'];

/**
 * Send a request about a graph until the node is ready for it. Subscribing only
 * queues the catch-up, and `subscribed` flips true at once, so the request itself is
 * the only honest sign that the graph has arrived. Gives back the last answer.
 */
async function postWhenReady(node, path, bearer, body, budgetMs = 120_000, notReady = NOT_READY) {
  const start = Date.now();
  for (;;) {
    const r = await api(node, path, { method: 'POST', bearer, body });
    const waitedMs = Date.now() - start;
    if (r.ok || !notReady.includes(r.json?.code) || waitedMs > budgetMs) return { ...r, waitedMs };
    await new Promise((res) => setTimeout(res, 3000));
  }
}

async function subscribe(check, node, bearer, contextGraphId) {
  const r = await postWhenReady(node, '/api/context-graph/subscribe', bearer, { contextGraphId });
  record(check, r.ok, r.ok ? `after ${r.waitedMs}ms` : `${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
}

// Every read names its context graph: a query without one is refused while the
// node holds a graph the caller cannot read. `includeContextGraphPartitions`
// lets `GRAPH ?g` reach the graph's own shared and verifiable memory graphs.
async function sparql(node, bearer, contextGraphId, query, scope = { includeContextGraphPartitions: true }) {
  const r = await api(node, '/api/query', {
    method: 'POST', bearer, timeoutMs: 60_000,
    body: { sparql: query, contextGraphId, ...scope },
  });
  if (!r.ok) throw new Error(`sparql node${node}: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
  return r.json?.result?.bindings ?? [];
}

/** Ask until `done`; when it gives up, `note` says what was seen last, or the last error. */
async function waitFor(fn, budgetMs = 90_000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < budgetMs) {
    try { last = await fn(); if (last?.done) return { ...last, waitedMs: Date.now() - start }; }
    catch (e) { last = { done: false, note: e.message }; }
    await new Promise((r) => setTimeout(r, 3000));
  }
  return { ...(last ?? {}), done: false, waitedMs: Date.now() - start };
}

const results = [];
function record(check, pass, detail) {
  results.push({ check, pass, detail });
  console.log(`[${pass === true ? 'PASS' : pass === false ? 'FAIL' : 'INFO'}] ${check}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
  const stamp = Date.now();
  const TOK = adminToken();
  console.log(`# v10.0.9 fix verification  stamp=${stamp}`);

  const mkAgent = async (node, label) => {
    const r = await api(node, '/api/agent/register', {
      method: 'POST', bearer: TOK, body: { name: `fx-${label}-${stamp}`, framework: 'verify-fixes' },
    });
    if (!r.ok) throw new Error(`register ${label}: ${r.status} ${JSON.stringify(r.json).slice(0, 200)}`);
    return { node, address: r.json.agentAddress, token: r.json.authToken };
  };

  // =====================================================================
  // #1779 — Markdown KA content must reach a peer, not just its metadata
  // =====================================================================
  {
    const author = await mkAgent(1, 'md-author');
    const peer = await mkAgent(2, 'md-peer');
    const cgId = `${author.address}/fx-md-${stamp}`;

    const create = await api(1, '/api/context-graph/create', {
      method: 'POST', bearer: author.token,
      body: { id: cgId, name: `FX md ${stamp}`, accessPolicy: 0, publishPolicy: 1, register: true },
    });
    record('#1779: CG registered', Boolean(create.ok && create.json.registered),
      create.json?.onChainId ? `onChainId=${create.json.onChainId}` : JSON.stringify(create.json).slice(0, 160));

    await subscribe('#1779: peer subscribed', 2, peer.token, cgId);

    // A Markdown document with headings — the exact shape that produced
    // blank-node section entities and triggered the skolem-ID rejection.
    const markdown = [
      `# Release ${stamp}`, '',
      'Intro paragraph for the release note.', '',
      '## Sync', '',
      'Public context graphs converge on both SWM and VM.', '',
      '## Notes', '',
      'Second section body text.', '',
    ].join('\n');

    // Route is POST /api/knowledge-assets/:name/wm/import-file and takes
    // multipart/form-data — not the legacy JSON /api/assertion/:name/import-file.
    const name = `fx-md-${stamp}`;
    const imp = await importFile(1, name, author.token, cgId, `${name}.md`, markdown);
    if (!imp.ok) {
      record('#1779: markdown imported', false, `${imp.status} ${JSON.stringify(imp.json).slice(0, 240)}`);
    } else {
      record('#1779: markdown imported', true, `${imp.json?.written ?? '?'} quads written`);

      const share = await api(1, `/api/knowledge-assets/${encodeURIComponent(name)}/swm/share`, {
        method: 'POST', bearer: author.token, body: { contextGraphId: cgId },
      });
      record('#1779: author shared markdown KA to SWM', share.ok,
        share.ok ? `status=${share.json?.status ?? 'ok'}` : JSON.stringify(share.json).slice(0, 200));

      // The bug's signature: the peer has metadata but no content. So compare what the
      // shared graph itself holds on both nodes. The view leaves out metadata graphs and
      // the author's own working copy. An import keeps the document's outline, not its
      // paragraphs, so the title and the section names show that it is the document.
      const headings = [`Release ${stamp}`, 'Sync', 'Notes'];
      const readShared = async (node, bearer) => {
        // sparql-scan-allow: R2 -- devnet-only harness, never run by node runtime; the view
        // holds only the one asset that this run shared
        const rows = await sparql(node, bearer, cgId, 'SELECT DISTINCT ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } }',
          { view: 'shared-working-memory' });
        const triples = rows.map((row) => JSON.stringify([row.s, row.p, row.o]));
        const names = rows.filter((row) => row.p === 'http://schema.org/name').map((row) => String(row.o).replace(/^"|"$/g, ''));
        const found = headings.filter((heading) => names.includes(heading)).length;
        return { triples, done: found === headings.length, note: `${triples.length} triples, ${found} of ${headings.length} headings` };
      };
      const onAuthor = await waitFor(() => readShared(1, author.token));
      record('#1779: the shared graph holds the document on the author\'s node', onAuthor.done, onAuthor.note);

      const onPeer = await waitFor(async () => {
        const peerSide = await readShared(2, peer.token);
        const missing = (onAuthor.triples ?? []).filter((triple) => !peerSide.triples.includes(triple)).length;
        return {
          done: onAuthor.done && peerSide.done && missing === 0 && peerSide.triples.length === onAuthor.triples.length,
          note: `${peerSide.note}, ${missing} of the author's ${onAuthor.triples?.length ?? 0} triples missing`,
        };
      });
      record('#1779: PEER has the same shared content (not just metadata)', onPeer.done,
        `${onPeer.done ? '' : 'gave up '}after ${onPeer.waitedMs}ms: ${onPeer.note}`);
    }
  }

  // =====================================================================
  // #1780 — a curator must be able to VM-publish a MEMBER's shared root
  // =====================================================================
  {
    const curator = await mkAgent(1, 'curator');
    const member = await mkAgent(2, 'member');
    const cgId = `${curator.address}/fx-cur-${stamp}`;

    const create = await api(1, '/api/context-graph/create', {
      method: 'POST', bearer: curator.token,
      body: { id: cgId, name: `FX curated ${stamp}`, accessPolicy: 0, publishPolicy: 0, register: true },
    });
    record('#1780: curated CG registered', Boolean(create.ok && create.json.registered),
      create.json?.onChainId ? `onChainId=${create.json.onChainId}` : JSON.stringify(create.json).slice(0, 200));

    // The member must be inside the CG's AGENT GATE to gossip SWM writes.
    // Creating a curated CG stamps only the curator into allowedAgents, and
    // resolveWorkspaceGossipSigningAgent (dkg-agent-crypto.ts:2505) refuses a
    // gossip write when no local agent key is in that set. Contrary to the
    // RFC-64 framing, a curated CG gates SWM submission too — not just VM
    // admission — so "member shares, curator publishes" requires this step.
    const addP = await api(1, `/api/context-graph/${encodeURIComponent(cgId)}/add-participant`, {
      method: 'POST', bearer: curator.token, body: { agentAddress: member.address },
    });
    record('#1780: member added to the CG agent gate', addP.ok,
      addP.ok ? `participant ${member.address.slice(0, 10)}…` : `${addP.status} ${JSON.stringify(addP.json).slice(0, 200)}`);

    await subscribe('#1780: member subscribed', 2, member.token, cgId);

    // MEMBER authors and shares into SWM (now inside the agent gate).
    const kaName = `fx-member-ka-${stamp}`;
    const subject = `urn:fx:${stamp}:member`;
    const graph = '';
    const shared = await postWhenReady(2, '/api/knowledge-assets', member.token, {
      name: kaName, contextGraphId: cgId, alsoShareSwm: true,
      quads: [
        { subject, predicate: 'https://schema.org/name', object: `"MemberAsset-${stamp}"`, graph },
        { subject, predicate: 'https://schema.org/description', object: '"shared by member, published by curator"', graph },
      ],
    });
    record('#1780: MEMBER shared an asset into SWM', shared.ok,
      shared.ok
        ? `status=${shared.json?.status} (writable after ${shared.waitedMs}ms)`
        : `${shared.json?.code ?? shared.status} after ${shared.waitedMs}ms: ${JSON.stringify(shared.json).slice(0, 200)}`);

    // Once a step has failed, nobody waits for what it would have led to: the suite's time is for the summary.
    const waitAfter = async (worked, look, limitMs) => (worked ? waitFor(look, limitMs)
      : { done: false, waitedMs: 0, note: 'nothing to wait for, the step before failed' });

    // Wait for the curator's node to actually hold the member's shared asset.
    const seen = await waitAfter(shared.ok, async () => {
      const b = await sparql(1, curator.token, cgId,
        `SELECT (COUNT(*) AS ?n) WHERE { GRAPH ?g { <${subject}> ?p ?o } }`);
      const n = Number(String(b[0]?.n ?? '0').replace(/"/g, '').split('^')[0]) || 0;
      return { done: n > 0, note: `${n} quads` };
    });
    record('#1780: curator node received the member-shared asset', seen.done === true,
      `${seen.done ? '' : 'gave up '}after ${seen.waitedMs}ms: ${seen.note}`);

    // THE FIX: the curator VM-publishes the MEMBER's asset, naming the member as its
    // author. That needs the member's seal on the curator's node, which may come a
    // moment after the content, so ask again for a while when it isn't there yet.
    const pub = await postWhenReady(1, `/api/knowledge-assets/${encodeURIComponent(kaName)}/vm/publish`, curator.token,
      { contextGraphId: cgId, selectedAuthorAgentAddress: member.address }, 60_000,
      ['ASSERTION_AUTHOR_NOT_RESIDENT', 'PUBLISH_NOT_FULL_SHARE']);
    const confirmed = pub.ok && pub.json?.status === 'confirmed'
      && String(pub.json.authorAddress).toLowerCase() === member.address.toLowerCase();
    record('#1780: CURATOR VM-published the MEMBER-shared root',
      confirmed,
      confirmed
        ? `confirmed, block=${pub.json.blockNumber}, ual=${String(pub.json.ual).slice(0, 60)}`
        : `http=${pub.status} after ${pub.waitedMs}ms: ${JSON.stringify(pub.json).slice(0, 260)}`);

    // The member's node did not publish it, so it learns of the publish from the chain.
    const learned = await waitAfter(confirmed, async () => {
      const b = await sparql(2, member.token, cgId,
        `SELECT ?o WHERE { <${subject}> <https://schema.org/name> ?o }`, { view: 'verifiable-memory' });
      return { done: b.length > 0, note: `${b.length} values` };
    }, 420_000);
    record('#1780: member node has the published version', learned.done,
      `${learned.done ? '' : 'gave up '}after ${learned.waitedMs}ms: ${learned.note}`);

    // The member opens the published version, adds to it, seals it and shares it.
    const goesOn = '"the member goes on"';
    let version;
    let refused = learned.done ? undefined : 'not tried, the member node has no published version to open';
    const waits = [];
    for (const [step, body] of [
      ['wm/pull-from', { layer: 'vm' }],
      ['wm/write', { quads: [{ subject, predicate: 'https://schema.org/description', object: goesOn, graph }] }],
      ['wm/finalize', {}],
      ['swm/share', {}],
    ]) {
      if (refused) break;
      const answer = await postWhenReady(2, `/api/knowledge-assets/${encodeURIComponent(kaName)}/${step}`, member.token,
        { contextGraphId: cgId, ...body }, 60_000, [...NOT_READY, 'KA_PROMOTE_RECOVERY_REQUIRED']);
      version = answer.json?.assertionVersion ?? version;
      waits.push(`${step} ${answer.waitedMs}ms`);
      // A share can answer 200 and say that the content did not go out.
      if (!answer.ok || (step === 'swm/share' && answer.json?.swmShared !== true)) {
        refused = `${step}: http=${answer.status} after ${answer.waitedMs}ms: ${JSON.stringify(answer.json).slice(0, 260)}`;
      }
    }
    record('#1780: MEMBER shared the next version under the same name', !refused && String(version) === '2',
      refused ?? `version ${version} (${waits.join(', ')})`);

    // One copy has to hold both what the member added and the name from the version before. This looks at the content
    // only: the member publishes from its own node, so nothing here needs the new seal on the curator's node.
    const nextVersion = `<${subject}> <https://schema.org/description> ${goesOn} ; <https://schema.org/name> ?name .`;
    const seenNext = await waitAfter(!refused, async () => {
      const b = await sparql(1, curator.token, cgId, `SELECT ?name WHERE { GRAPH ?g { ${nextVersion} } }`);
      return { done: b.length > 0, note: `${b.length} values` };
    }, 180_000);
    record('#1780: curator node received the next version', seenNext.done,
      `${seenNext.done ? '' : 'gave up '}after ${seenNext.waitedMs}ms: ${seenNext.note}`);

    // The asset belongs to its author, so the member's own node publishes the next version.
    const update = refused ? undefined
      : await postWhenReady(2, `/api/knowledge-assets/${encodeURIComponent(kaName)}/vm/publish`, member.token,
        { contextGraphId: cgId }, 60_000);
    const updated = update?.ok === true && update.json?.status === 'confirmed'
      && Boolean(pub.json?.ual) && String(update.json.ual).toLowerCase() === String(pub.json.ual).toLowerCase();
    record('#1780: MEMBER published the next version of the same asset', updated,
      updated
        ? `confirmed, block=${update.json.blockNumber}`
        : update === undefined ? 'not tried, the next version was not shared'
          : `http=${update.status} after ${update.waitedMs}ms: ${JSON.stringify(update.json).slice(0, 260)}`);
    const learnedNext = await waitAfter(updated, async () => {
      const b = await sparql(1, curator.token, cgId, `SELECT ?name WHERE { ${nextVersion} }`, { view: 'verifiable-memory' });
      return { done: b.length > 0, note: `${b.length} values` };
    }, 420_000);
    record('#1780: curator node has the next version as published', learnedNext.done,
      `${learnedNext.done ? '' : 'gave up '}after ${learnedNext.waitedMs}ms: ${learnedNext.note}`);
  }

  const passed = results.filter((r) => r.pass === true).length;
  const failed = results.filter((r) => r.pass === false);
  console.log(`\n=== ${passed}/${results.filter((r) => typeof r.pass === 'boolean').length} checks passed ===`);
  for (const f of failed) console.log(`  FAILED: ${f.check} — ${f.detail}`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((e) => { console.error(`FATAL: ${e.stack || e.message}`); process.exit(2); });
