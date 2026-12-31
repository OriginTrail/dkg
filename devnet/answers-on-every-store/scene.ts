// SPDX-License-Identifier: Apache-2.0
/**
 * The network of a suite: the six nodes of the devnet and a seventh on the
 * embedded store, one public graph that node 1 writes, and what every node has
 * to show. Shared by answers-on-every-store and answers-expired-shares.
 */
import { expect, type TestContext } from 'vitest';
import { detectDevnet, sleep, subscribeToGraph, type DevnetNode } from '../_bootstrap/harness.js';
import {
  addEmbeddedNode, ask, brief, canRetry, request, storesOfDevnet, until,
  type Answer, type Ask, type StoreKind, type TemporaryNode,
} from './nodes.js';
import { EVERY_TITLE, SHARED_VIEW, makeData, rightRows, statementsOf, type Question, type Route, type Task } from './questions.js';

export const MINUTE = 60_000;
export interface Held { published: Task[]; shared: Task[] }

/** The JSON of an answer that has to be a success. */
export function done(answer: Answer, what: string): any {
  if (answer.status < 200 || answer.status >= 300) throw new Error(`${what}: ${brief(answer)}`);
  return answer.json;
}

/** Sends a request again while the node says "try again" (or that the share still has to be finished, 207). */
async function steadily(what: string, send: () => Promise<Answer>, again = send): Promise<any> {
  let answer = await send();
  await until(what, 2 * MINUTE, async () => {
    if (answer.status !== 207 && !canRetry(answer)) return null;
    const last = brief(answer);
    answer = await again();
    return last;
  });
  return done(answer, what);
}

const { present, missing } = storesOfDevnet();
const REQUIRE_ALL = process.env.DKG_REQUIRE_ALL_STORES === '1';

export class Scene {
  readonly run = Date.now().toString(36);
  readonly data = makeData(this.run);
  /** The kinds of store that take part. */
  readonly present = present;
  /** What to say about the kinds this devnet does not have; empty when all are there. */
  readonly notRun = missing.length === 0 ? '' : `NOT RUN on ${missing.join(' and ')}: no node of this devnet has such a store`;
  nodes: DevnetNode[] = [];
  writer!: DevnetNode;
  graph = '';
  private temporary: TemporaryNode | undefined;

  constructor(private readonly suite: string) {}

  async open(): Promise<void> {
    const state = await detectDevnet(6);
    if (!state) throw new Error('No devnet found. Run: pnpm run build && ./scripts/devnet.sh start 6');
    this.temporary = await addEmbeddedNode();
    this.nodes = [...Object.values(state.nodes), this.temporary.node];
    this.writer = state.nodes[1]!;
    for (const store of present) console.log(`[${this.suite}] ${store.name}: ${this.nodesOf(store).map((node) => `node${node.num}`).join(', ')}`);
  }

  close(): void {
    const left = this.temporary?.remove();
    if (this.notRun) console.warn(`[${this.suite}] ${this.notRun}`);
    expect(left ?? null, 'the temporary node is removed').toBeNull();
  }

  nodesOf(store: StoreKind): DevnetNode[] {
    return store.nums.length ? this.nodes.filter((node) => store.nums.includes(node.num)) : [this.temporary!.node];
  }

  /** The node of a kind that gets restarted: not the writer, which knows its own graph without loading it from others. */
  readerOf(store: StoreKind): DevnetNode {
    return this.nodesOf(store).find((node) => node.num !== this.writer.num)!;
  }

  /** Fails when a kind of store is missing that has to be there; by hand, without that demand, the test counts as skipped. */
  expectEveryStore(ctx: TestContext): void {
    expect(REQUIRE_ALL ? missing : [], `DKG_REQUIRE_ALL_STORES=1, but ${this.notRun}`).toEqual([]);
    expect(present.filter((store) => this.readerOf(store) === undefined), 'every kind has a node that only reads').toEqual([]);
    if (this.notRun) ctx.skip(this.notRun);
  }

  asking(question: Question, route: Route, held: Held): Ask {
    return {
      name: `${question.name}, ${route.name}`, contextGraphId: this.graph, sparql: question.sparql, options: route.options,
      right: rightRows(question, route, held), ordered: question.ordered,
    };
  }

  /** Waits until every node answers with exactly these titles on this route. */
  async everyNodeShows(route: Route, held: Held, limitMs = 4 * MINUTE): Promise<void> {
    const waiting = await Promise.allSettled(this.nodes.map((node) => until(
      `node${node.num} shows the right tasks on ${route.name}`, limitMs, async () => (await ask(node, this.asking(EVERY_TITLE, route, held))).problem,
    )));
    expect(waiting.flatMap((w) => (w.status === 'rejected' ? [String(w.reason.message)] : []))).toEqual([]);
  }

  /** After every node has shown exactly these titles: they go on doing so for this long. "Try again" is no answer and passes, but not alone. */
  async everyNodeKeepsShowing(route: Route, held: Held, forMs: number): Promise<void> {
    const wrong = await Promise.all(this.nodes.map(async (node) => {
      const began = Date.now();
      let right = 0;
      do {
        const { answer, problem } = await ask(node, this.asking(EVERY_TITLE, route, held));
        if (problem === null) right += 1;
        else if (!canRetry(answer)) return [`node${node.num}, ${Math.round((Date.now() - began) / 1000)} s after the right rows: ${problem}`];
        await sleep(2_000);
      } while (Date.now() - began < forMs);
      return right === 0 ? [`node${node.num}: only "try again" for ${forMs / 1000} s`] : [];
    }));
    expect(wrong.flat(), `every node keeps showing the right tasks on ${route.name}`).toEqual([]);
  }

  // ── The temporary node, away while node 1 shares ──

  /**
   * Shares these tasks while the temporary node is off, and starts it again
   * without its older catch-up: only the signed catalog can bring it the
   * shares then. The subscription has to be complete before the stop. An
   * incomplete one is caught up at the start in the older way, whatever the
   * switches say.
   */
  async shareWhileTemporaryNodeIsOff(tasks: readonly Task[]): Promise<{ node: DevnetNode; olderCatchUp: () => string[] }> {
    const { node, stop, startWithoutOlderCatchUp } = this.temporary!;
    await stop();
    for (const task of tasks) await this.share(task);
    const written = await startWithoutOlderCatchUp();
    return { node, olderCatchUp: () => written(this.graph) };
  }

  async temporaryNodeIsCaughtUp(): Promise<void> {
    const { node } = this.temporary!;
    await until(`node${node.num} has caught up its subscription`, 4 * MINUTE, async () => {
      const answer = await request(node, 'GET', '/api/context-graph/subscriptions');
      const row = answer.json?.subscriptions?.find((one: { contextGraphId: string }) => one.contextGraphId === this.graph);
      return row?.synced === true ? null : row ? JSON.stringify(row) : brief(answer);
    });
  }

  // ── Writing, all on node 1 ──

  /** Makes the public graph; every other node subscribes to it. */
  async makeGraph(): Promise<void> {
    const name = `answers-${this.run}`;
    const made = await steadily('make the graph', () => request(this.writer, 'POST', '/api/context-graph/create', {
      id: name, name, accessPolicy: 0, publishPolicy: 1, register: true,
    }, 3 * MINUTE));
    this.graph = made.created ?? made.contextGraphId ?? made.id;
    expect(made.registered, JSON.stringify(made)).not.toBe(false);
    for (const node of this.nodes) {
      if (node === this.writer) continue;
      await until(`node${node.num} subscribes`, MINUTE, async () => {
        const answer = await subscribeToGraph(node, this.graph);
        return answer.status < 300 ? null : brief(answer);
      });
    }
  }

  async share(task: Task): Promise<void> {
    await steadily(`share ${task.title}`, () => request(this.writer, 'POST', '/api/knowledge-assets', {
      contextGraphId: this.graph, name: assetName(task), quads: statementsOf(task), alsoShareSwm: true,
    }, 90_000), () => this.onAsset(task, 'swm/share'));
  }

  async publish(task: Task): Promise<void> {
    await this.share(task);
    await steadily(`publish ${task.title}`, () => this.onAsset(task, 'vm/publish'));
  }

  /** A new version of a published asset: its draft is opened from the published copy, emptied, and written anew. */
  async update(task: Task): Promise<void> {
    await steadily(`open ${task.title}`, () => this.onAsset(task, 'wm/pull-from', { layer: 'vm', onConflict: 'replace' }));
    await steadily(`empty ${task.title}`, () => this.onAsset(task, 'wm/discard'));
    await this.publish(task);
  }

  // ── Reading a file, on any node ──

  /** Imports a Markdown file into a local graph of this node, shares it there, and looks for its sections. */
  async readsMarkdown(node: DevnetNode): Promise<void> {
    const graph = `markdown-${this.run}-${node.num}`;
    done(await request(node, 'POST', '/api/context-graph/create', { id: graph, name: graph, accessPolicy: 0, publishPolicy: 1, register: false }), 'make a local graph');
    const form = new FormData();
    form.set('contextGraphId', graph);
    form.set('file', new Blob([DOCUMENT], { type: 'text/markdown' }), 'notes.md');
    done(await request(node, 'POST', '/api/knowledge-assets/notes/wm/import-file', form), `node${node.num} imports the file`);
    await steadily(`node${node.num} shares the file`, () => request(node, 'POST', '/api/knowledge-assets/notes/swm/share', { contextGraphId: graph }, 90_000));
    await until(`node${node.num} shows the sections of the file`, MINUTE, async () => (await ask(node, {
      name: 'the sections', contextGraphId: graph, sparql: SECTIONS, options: SHARED_VIEW.options, right: SECTIONS_OF_DOCUMENT,
    })).problem);
  }

  private onAsset(task: Task, verb: string, body: object = {}): Promise<Answer> {
    return request(this.writer, 'POST', `/api/knowledge-assets/${assetName(task)}/${verb}`, { contextGraphId: this.graph, ...body }, 3 * MINUTE);
  }
}

const assetName = (task: Task): string => task.id.split(':').at(-1)!;

const DOCUMENT = `# Trip notes

## First steps

### What to pack (2)

## Caf\u00E9s and trains
`;
const SECTIONS = 'SELECT ?in ?section WHERE { ?a <http://dkg.io/ontology/hasSection> ?b ; <http://schema.org/name> ?in . ?b <http://schema.org/name> ?section }';
const SECTIONS_OF_DOCUMENT = [
  { in: 'Trip notes', section: 'First steps' },
  { in: 'First steps', section: 'What to pack (2)' },
  { in: 'Trip notes', section: 'Caf\u00E9s and trains' },
];
