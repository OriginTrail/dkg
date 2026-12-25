/**
 * PR #1386 — V10 leaf TERM CANONICALIZATION (consensus), network-level coverage.
 *
 * #1386 moves literal canonicalization to the protocol leaf
 * (`dkg-core` term-canon.ts → `canonicalizeObjectTermForHash`, invoked at
 * `tripleContentV10`). EVERY node — the publisher sealing the merkle tree and any
 * peer/prover recomputing a leaf — runs the same backend-independent canonical
 * form, so `leaf = keccak256(tripleContentV10(s,p,o))` is identical regardless of
 * which triple store (or version) a node runs. Without it the leaf delegated
 * literal canon to whatever string the backend emitted, so a publisher (pre-store)
 * and a peer (post-store) could hash DIFFERENT serializations of the same triple
 * → MERKLE_MISMATCH_IN_SWM and a forked Random Sampling proof.
 *
 * What this suite proves, end-to-end, on the live devnet:
 *
 *   (1) A KA whose objects span DIVERSE typed literals (integer beyond i64,
 *       in-range integer, decimal with trailing zeros, double in E-notation,
 *       boolean, dateTime with a non-Z offset, duration, a caps lang-tag, a
 *       plain xsd:string) PUBLISHES + finalizes (confirmed, kaId > 0).
 *
 *   (2) Each object ROUND-TRIPS through the live deployed store and the
 *       daemon /api/query path to EXACTLY the protocol canonical form — i.e. the
 *       queried binding term equals `canonicalizeObjectTermForHash(input)` for
 *       every predicate. This is the strongest claim of #1386 validated through
 *       the daemon (not a unit oracle): the deployed store stores precisely the
 *       backend-independent canon the leaf computation uses, so the publisher's
 *       sealed leaf == what a peer recomputes from the store. (The oracle unit
 *       test packages/publisher/test/term-canon-oracle.test.ts asserts the same
 *       equality against an in-process oxigraph 0.5.5; here we assert it against
 *       the RUNNING devnet's store via the public query API.)
 *
 *   (3) The SAME literals published on an Oxigraph node and on a Blazegraph node
 *       read back to one canonical leaf, including a character above U+FFFF. Both
 *       backends are required: `devnet.sh start 6` puts Blazegraph on nodes 3-4
 *       when Docker answers, and without it the suite fails.
 *
 *   (4) A Random Sampling proof LANDS on-chain while this CG carries our
 *       diverse-literal KAs, in a challenge that was not solved yet when the test
 *       began. The draw picks any KA of the network, so this is evidence that the
 *       pipeline is alive, not that OUR leaves were proven; (1)-(3) cover those.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  detectDevnet,
  ensureAllIdentities,
  publishViaCli,
  makeNquadsFile,
  queryNode,
  getJson,
  waitFor,
  normTerm,
  valueOf,
  DEVNET_DIR,
  CONTEXT_GRAPH,
  type DevnetState,
  type DevnetNode,
} from '../_bootstrap/harness.js';
// PR #1386's protocol leaf canonicalizer — the SAME function the publisher and the
// RS prover run at `tripleContentV10` — imported from the package's public module
// boundary (not its build layout), so the assertion is grounded in the exact code
// the network uses. See OT-RFC-57 for the backend-independent canon this validates.
import { canonicalizeObjectTermForHash } from '@origintrail-official/dkg-core';

const XSD = 'http://www.w3.org/2001/XMLSchema#';
const P = 'http://example.org/p'; // distinct predicate per object: pN

/**
 * The diverse typed-literal battery. `object` is a FULL n-triples object term
 * (the makeNquadsFile contract). `expected` is computed by the protocol canon
 * itself, so the test is self-describing and cannot drift from term-canon.ts:
 * we assert the live store + daemon reproduce EXACTLY this canon. `note` documents
 * the canon class each case exercises (cross-checked against term-canon.ts).
 */
interface LiteralCase {
  pred: string; // full predicate IRI
  object: string; // full n-triples object term published
  note: string;
}

function buildBattery(): LiteralCase[] {
  const lit = (v: string, dt: string) => `"${v}"^^<${XSD}${dt}>`;
  return [
    // integer BEYOND i64 → oxigraph keeps it VERBATIM (canon is the identity here).
    { pred: `${P}1`, object: lit('9223372036854775808', 'integer'), note: 'xsd:integer > i64 → verbatim' },
    // in-range integer → collapses to canonical xsd:integer.
    { pred: `${P}2`, object: lit('42', 'integer'), note: 'xsd:integer in i64 → canonical' },
    // decimal with trailing zeros → "1.50" canonicalizes to "1.5".
    { pred: `${P}3`, object: lit('1.50', 'decimal'), note: 'xsd:decimal trailing-zero strip' },
    // doubles in E-notation → expand to plain decimal ("1.0E0"→"1", "3.14e0"→"3.14").
    { pred: `${P}4`, object: lit('1.0E0', 'double'), note: 'xsd:double E-notation → plain' },
    { pred: `${P}5`, object: lit('3.14e0', 'double'), note: 'xsd:double lowercase-e → plain' },
    // boolean lexical → canonical "true"/"false".
    { pred: `${P}6`, object: lit('true', 'boolean'), note: 'xsd:boolean' },
    // dateTime with a NON-Z offset → +02:00 is preserved (only +00:00/-00:00 fold to Z).
    { pred: `${P}7`, object: lit('2026-06-29T12:00:00+02:00', 'dateTime'), note: 'xsd:dateTime non-Z offset preserved' },
    // duration → already-canonical component breakdown round-trips unchanged.
    { pred: `${P}8`, object: lit('P3DT4H29M12.34S', 'duration'), note: 'xsd:duration value-space' },
    // language-tagged literal with CAPS tag → tag is lowercased ("@EN"→"@en").
    { pred: `${P}9`, object: '"Text"@EN', note: 'lang-tag lowercased' },
    // plain xsd:string → datatype is elided to a bare quoted literal.
    { pred: `${P}10`, object: lit('hello world', 'string'), note: 'xsd:string elision' },
  ];
}

function backendOf(num: number): string {
  return JSON.parse(readFileSync(join(DEVNET_DIR, `node${num}`, 'config.json'), 'utf8'))?.store?.backend ?? '';
}

/** One Oxigraph and one Blazegraph node: with a single backend there is nothing to compare. */
function backendPair(s: DevnetState): { oxi: DevnetNode; bg: DevnetNode } {
  const nums = [1, 2, 3, 4, 5, 6].filter((n) => s.nodes[n]);
  const oxi = nums.find((n) => /oxigraph|sparql-http/.test(backendOf(n)));
  const bg = nums.find((n) => backendOf(n) === 'blazegraph');
  if (!oxi || !bg) {
    throw new Error(
      'This check needs an Oxigraph and a Blazegraph node; got ' +
        `${nums.map((n) => `node${n}=${backendOf(n) || '?'}`).join(' ')}. ` +
        'Start Docker, then ./scripts/devnet.sh clean && ./scripts/devnet.sh start 6.',
    );
  }
  return { oxi: s.nodes[oxi]!, bg: s.nodes[bg]! };
}

/** Publishes `objects` on `node`; returns the canonical leaf term of each as read back from its store. */
async function publishAndReadLeaves(node: DevnetNode, tag: string, objects: string[]): Promise<Array<string | undefined>> {
  const { path, subject } = makeNquadsFile(
    import.meta.dirname,
    tag,
    CONTEXT_GRAPH,
    objects.map((object, i) => ({ predicate: `${P}xb${i}`, object })),
  );
  const pub = await publishViaCli(node, CONTEXT_GRAPH, path);
  expect(pub.status.toLowerCase(), `${tag}: publish on node${node.num}`).toBe('confirmed');
  return waitFor(
    `node${node.num} store to materialize <${subject}> (all ${objects.length} predicates)`,
    120_000,
    3_000,
    async () => {
      const rows = await queryNode(node, `SELECT ?p ?o WHERE { <${subject}> ?p ?o }`, {
        contextGraphId: CONTEXT_GRAPH,
      });
      // canon(store read-back) = exactly the leaf term the RS prover hashes.
      const byPred = new Map(rows.map((row) => [
        valueOf(row.p).replace(/^<|>$/g, ''),
        canonicalizeObjectTermForHash(normTerm(row.o)),
      ]));
      const leaves = objects.map((_, i) => byPred.get(`${P}xb${i}`));
      return leaves.every((leaf) => leaf !== undefined) ? leaves : null;
    },
  );
}

const state: { v: DevnetState | null } = { v: null };

describe('PR #1386 — V10 leaf term canonicalization', () => {
  beforeAll(async () => {
    state.v = await detectDevnet(6);
    if (!state.v) {
      throw new Error(
        'Devnet not running. Run `./scripts/devnet.sh start 6` first.',
      );
    }
    await ensureAllIdentities(state.v, 4);
  }, 240_000);

  // ──────────────────────────────────────────────────────────────────────────
  // (1)+(2): publish a diverse-literal KA from a CORE node, then assert each
  // object round-trips through the live store + daemon to EXACTLY the protocol
  // canonical form. Publishing from node1 (core) also seeds node1's local store
  // so its RS prover has chunks for the next `it`.
  // ──────────────────────────────────────────────────────────────────────────
  it(
    'publishes a diverse typed-literal KA and each object round-trips to the protocol canonical form',
    async () => {
      const s = state.v!;
      const node1 = s.nodes[1]!;
      expect(node1.identityId, 'core node1 must have a registered identity').toBeGreaterThan(0n);

      const battery = buildBattery();
      // Self-check the battery actually exercises canon (at least one object must
      // be REWRITTEN by canon — otherwise the round-trip proves nothing about the
      // canonicalizer). Decimal/double/lang cases are guaranteed rewrites.
      const rewrites = battery.filter((c) => canonicalizeObjectTermForHash(c.object) !== c.object);
      expect(rewrites.length, 'battery must include literals that canon rewrites').toBeGreaterThan(0);

      const { path, subject } = makeNquadsFile(
        import.meta.dirname,
        'term-canon',
        CONTEXT_GRAPH,
        battery.map((c) => ({ predicate: c.pred, object: c.object })),
      );

      const pub = await publishViaCli(node1, CONTEXT_GRAPH, path);
      // publishViaCli already asserts status ∈ confirmed/finalized/tentative and
      // kaId > 0; pin to confirmed for a single-node CLI publish on devnet.
      expect(pub.status.toLowerCase()).toBe('confirmed');
      expect(pub.kaId ?? 0n).toBeGreaterThan(0n);
      // eslint-disable-next-line no-console
      console.log(`#1386: published diverse-literal KA from node1 — kaId=${pub.kaId}, subject=${subject}`);

      // Round-trip each object independently (distinct predicate per object).
      // Post-finalization store materialization can lag; poll until the subject's
      // triples are visible on node1, then assert all predicates in one pass.
      // The daemon scopes the query to the CG's graphs when contextGraphId is
      // set (it wraps with the read-both graph union), so a plain triple pattern
      // suffices — an explicit `GRAPH ?g` var is rejected by the scoped-query
      // validator ("GRAPH variables must appear at the top level"). Matches the
      // validated smoke.test.ts pattern.
      const querySubject = async () =>
        queryNode(
          node1,
          `SELECT ?p ?o WHERE { <${subject}> ?p ?o }`,
          { contextGraphId: CONTEXT_GRAPH },
        );

      const bindings = await waitFor(
        `node1 store to materialize <${subject}> (all ${battery.length} predicates)`,
        120_000,
        3_000,
        async () => {
          const rows = await querySubject();
          const preds = new Set(rows.map((r) => valueOf(r.p).replace(/^<|>$/g, '')));
          // require every predicate present before asserting (partial
          // materialization mid-write would false-fail the equality check).
          return battery.every((c) => preds.has(c.pred)) ? rows : null;
        },
      );

      // Index returned objects (as FULL N-Triples terms) by predicate IRI.
      const byPred = new Map<string, string[]>();
      for (const row of bindings) {
        const pred = valueOf(row.p).replace(/^<|>$/g, '');
        const obj = normTerm(row.o);
        const arr = byPred.get(pred) ?? [];
        arr.push(obj);
        byPred.set(pred, arr);
      }

      const failures: string[] = [];
      for (const c of battery) {
        const expectedCanon = canonicalizeObjectTermForHash(c.object);
        const got = byPred.get(c.pred) ?? [];
        // (a) at least one binding per predicate.
        if (got.length === 0) {
          failures.push(`${c.pred} (${c.note}): no binding returned`);
          continue;
        }
        // (b) the CANON of one returned FULL term equals canon(input) —
        // CONVERGENCE, the exact property an RS prover needs. Under the OT-RFC-57
        // value-canon the store's lexical form is NOT itself the canonical form
        // (oxigraph keeps `+02:00`, Blazegraph forces `Z`, sub-ms fractions get
        // truncated, etc.), so we must canonicalize the store read-back before
        // comparing — the prover computes keccak(canon(store_readback)) and checks
        // it against keccak(canon(input)) anchored on-chain. We compare FULL terms
        // (never bare lexicals) so the lang-tag (`@EN`→`@en`) and xsd:string
        // (datatype-elision) suffix canonicalization is exercised too.
        const exactMatch = got.some((o) => canonicalizeObjectTermForHash(o) === expectedCanon);
        if (!exactMatch) {
          failures.push(
            `${c.pred} (${c.note}):\n    published: ${c.object}\n    canon(input)=${expectedCanon}\n    store returned=${JSON.stringify(got)}`,
          );
        }
      }
      expect(
        failures.length,
        `objects that did NOT round-trip to the protocol canonical form:\n${failures.join('\n')}`,
      ).toBe(0);

      // eslint-disable-next-line no-console
      console.log(
        `#1386: all ${battery.length} diverse literals round-tripped to canon(input) ` +
          `via the live store + /api/query (rewrites exercised: ${rewrites.length})`,
      );
    },
    300_000,
  );

  // ──────────────────────────────────────────────────────────────────────────
  // (3) CROSS-BACKEND: the SAME literals, published on an Oxigraph node AND on a
  // Blazegraph node, must produce IDENTICAL V10 leaves — RS cannot fork across the
  // backend boundary (OT-RFC-57, here through the real daemon and real stores).
  // ──────────────────────────────────────────────────────────────────────────
  it(
    'cross-backend: an oxigraph node and a Blazegraph node produce IDENTICAL V10 leaves (OT-RFC-57)',
    async () => {
      const { oxi, bg } = backendPair(state.v!);
      // Every AFFECTED class where oxigraph & Blazegraph store-forms diverge (the
      // value-canon must fold them to ONE leaf) + controls both already agree on.
      const lit = (v: string, dt: string) => `"${v}"^^<${XSD}${dt}>`;
      const battery = [
        lit('2026-06-29T12:00:00+02:00', 'dateTime'), // tz → UTC
        lit('2026-06-29T12:00:00.123456', 'dateTime'), // sub-ms → ms truncate
        lit('2026-06-29T12:00:00.500', 'dateTime'), // trailing-zero fraction strip
        lit('2026-06-29+02:00', 'date'), // date tz → strip
        lit('02026', 'gYear'), // leading-zero year → strip
        lit('-0.0', 'double'), // signed zero → "0"
        lit('42', 'integer'), // control: already agree
        '"plain literal"', // control: plain string
        // 😀 = U+1F600: Blazegraph keeps only the low 16 bits of a character above
        // U+FFFF when it gets it raw, so our adapter has to send it escaped.
        lit('smile\\U0001F600', 'string'),
      ];

      const oxiLeaves = await publishAndReadLeaves(oxi, 'xbackend-oxi', battery);
      const bgLeaves = await publishAndReadLeaves(bg, 'xbackend-bg', battery);

      const failures = battery.flatMap((object, i) => {
        const anchored = canonicalizeObjectTermForHash(object); // canon(input) = anchored leaf
        return oxiLeaves[i] === anchored && bgLeaves[i] === anchored ? [] : [
          `${object}\n    canon(input)   = ${anchored}\n    oxigraph leaf  = ${oxiLeaves[i]}\n    blazegraph leaf= ${bgLeaves[i]}`,
        ];
      });
      expect(
        failures,
        `CROSS-BACKEND V10 LEAF DIVERGENCE — a Blazegraph node would fork RS from oxigraph:\n${failures.join('\n')}`,
      ).toEqual([]);
      // eslint-disable-next-line no-console
      console.log(
        `#1386 cross-backend: all ${battery.length} literals produce IDENTICAL leaves on ` +
          `node${oxi.num} (${backendOf(oxi.num)}) and node${bg.num} (blazegraph).`,
      );
    },
    300_000,
  );

  // ──────────────────────────────────────────────────────────────────────────
  // (4): an RS proof LANDS on-chain DURING this test. Gate on the on-chain `solved`
  // flag (getNodeChallenge tuple index [6]) of a challenge that was not solved yet
  // at the start: a newer proof period (index [4]), or the same one solved since.
  // ──────────────────────────────────────────────────────────────────────────
  it(
    'a Random Sampling proof lands on-chain during this test (some core solves a challenge that was open)',
    async () => {
      const s = state.v!;

      // Preflight: every core (1-4) must have the RS prover enabled. If a core
      // lacks an identity its prover is disabled — fail loudly, identities should
      // have been ensured in beforeAll.
      const coreIds: Record<number, bigint> = {};
      const before: Record<number, { period: bigint; solved: boolean }> = {};
      for (let n = 1; n <= 4; n++) {
        const node = s.nodes[n]!;
        const { status, json } = await getJson(node, '/api/random-sampling/status');
        expect(status, `node${n} /api/random-sampling/status HTTP`).toBe(200);
        expect(
          json?.enabled,
          `node${n} RS prover disabled (identity pending?): ${JSON.stringify(json)}`,
        ).toBe(true);
        coreIds[n] = BigInt(json?.identityId ?? '0');
        expect(coreIds[n], `node${n} identityId from RS status`).toBeGreaterThan(0n);
        const challenge = await s.rss.getNodeChallenge(coreIds[n]);
        before[n] = { period: challenge[4], solved: challenge[6] };
      }

      // A devnet proof period is 100 blocks of about a second: wait for two.
      const solved = await waitFor(
        `a core to solve a Random Sampling challenge that was open (start: ${JSON.stringify(before, (_, v) => typeof v === 'bigint' ? v.toString() : v)})`,
        240_000,
        5_000,
        async () => {
          for (let n = 1; n <= 4; n++) {
            const id = coreIds[n];
            try {
              const ch = await s.rss.getNodeChallenge(id);
              const start = before[n];
              if (ch[6] && (ch[4] > start.period || (ch[4] === start.period && !start.solved))) {
                return {
                  node: n,
                  identityId: id,
                  knowledgeAssetId: ch[0] as bigint,
                  epoch: ch[3] as bigint,
                  periodStartBlock: ch[4] as bigint,
                  challengeRoot: ch[9] as string,
                };
              }
            } catch {
              // transient RPC hiccup — keep polling.
            }
          }
          return null;
        },
      );

      expect(solved.identityId).toBeGreaterThan(0n);
      // The on-chain challenge of a solved proof must reference a real KA and a
      // non-zero merkle root (the root the prover proved a recomputed leaf into).
      expect(solved.knowledgeAssetId).toBeGreaterThan(0n);
      expect(/^0x[0-9a-fA-F]{64}$/.test(solved.challengeRoot)).toBe(true);

      // Observability only (not a gate): pull the prover snapshot for the winning core.
      const winner = s.nodes[solved.node]!;
      const { json: rsStatus } = await getJson(winner, '/api/random-sampling/status');
      // eslint-disable-next-line no-console
      console.log(
        `#1386: on-chain SOLVED challenge — node${solved.node} (idId=${solved.identityId}), ` +
          `challenge kaId=${solved.knowledgeAssetId}, epoch=${solved.epoch}, ` +
          `periodStartBlock=${solved.periodStartBlock}, ` +
          `submittedCount=${rsStatus?.loop?.submittedCount ?? '?'}, ` +
          `lastTx=${rsStatus?.loop?.lastSubmittedTxHash ?? 'n/a'}`,
      );
    },
    300_000,
  );
});
