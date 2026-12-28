import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DkgMemorySearchManager } from '../src/DkgMemoryPlugin.js';
import { DkgDaemonClient } from '../src/dkg-client.js';

const QUESTION = 'What do you know about harbourlantern?';
const FACT = 'The harbourlantern is kept where the north quay ends.';
const earlier = (count: number) => Array.from({ length: count }, (_, i) => [
  `What do you know about topic${i}?`,
  `Nothing is stored on topic${i} yet.`,
]).flat();

type Query = (sparql: string, layer: { view?: string; contextGraphId?: string }) => Promise<unknown>;

function managerFor(query: Query) {
  const client = new DkgDaemonClient({ baseUrl: 'http://127.0.0.1:1' });
  const spy = vi.spyOn(client, 'query').mockImplementation(query as DkgDaemonClient['query']);
  const manager = new DkgMemorySearchManager({
    client,
    resolver: {
      getSession: () => ({ agentAddress: 'peer-ranking-test' }),
      getDefaultAgentAddress: () => 'peer-ranking-test',
      listAvailableContextGraphs: () => [],
    },
  });
  return { manager, query: spy };
}

/** Answers like a store: the rows with any of the words, up to the limit, in the order given. */
function answer(texts: string[], sparql: string) {
  const words = [...sparql.matchAll(/CONTAINS\(LCASE\(STR\(\?text\)\), "([^"]*)"\)/g)].map((match) => match[1]);
  const rows = texts.filter((text) => words.some((word) => text.toLowerCase().includes(word)));
  return {
    result: {
      bindings: rows.slice(0, Number(/LIMIT (\d+)/.exec(sparql)![1])).map((text) => ({ uri: `urn:${text}`, text })),
    },
  };
}

const drafts = (texts: string[]): Query => async (sparql, layer) =>
  answer(layer.view === 'working-memory' ? texts : [], sparql);

const secondRound = (sparql: string) => sparql.includes('LIMIT 50');

afterEach(() => vi.restoreAllMocks());

describe('memory search order and second round', () => {
  it('puts a stored fact before thirty earlier questions that share five of its words', async () => {
    const { manager, query } = managerFor(drafts([...earlier(30), FACT]));
    const hits = await manager.search(QUESTION, { maxResults: 10 });
    expect(hits[0].snippet).toBe(FACT);
    expect(hits[0].score).toBeCloseTo(1 / 6);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('finds the fact by its name among 20,000 rows of everyday words', async () => {
    const store = new OxigraphStore();
    try {
      const texts = [...earlier(10_000), FACT];
      await store.insert(texts.map((text, i) => ({
        subject: `urn:memory:${i}`, predicate: 'urn:memory:text', object: JSON.stringify(text), graph: '',
      })));
      const { manager, query } = managerFor(async (sparql, layer) => {
        if (layer.view !== 'working-memory') return { result: { bindings: [] } };
        // Which rows a store hands over first is not ours to say: here the fact is never among the first 200.
        const found = await store.query(sparql.replace('LIMIT 200', 'LIMIT 201'));
        const rows = found.type === 'bindings' ? found.bindings : [];
        return { result: { bindings: secondRound(sparql) ? rows : rows.filter((row) => !row.text.includes('north quay')).slice(0, 200) } };
      });
      const { hits } = await manager.runSearch(QUESTION, { maxResults: 10, caller: 'tool' });
      expect(query).toHaveBeenCalledTimes(4);
      expect(hits[0].snippet).toContain('north quay');
    } finally {
      await store.close();
    }
  });

  it('asks nothing a second time when no layer was full', async () => {
    const { manager, query } = managerFor(drafts(earlier(30)));
    await manager.search(QUESTION);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('asks only the full layer a second time, for the words no row had', async () => {
    const { manager, query } = managerFor(drafts([...earlier(250), FACT]));
    await manager.search(QUESTION);
    expect(query).toHaveBeenCalledTimes(4);
    const [sparql, layer] = query.mock.calls[3];
    expect(secondRound(sparql)).toBe(true);
    expect(layer).toMatchObject({ view: 'working-memory' });
    expect(sparql.match(/CONTAINS\(/g)).toHaveLength(1);
    expect(sparql).toContain('"harbourlantern"');
  });

  it('keeps the rows of the first round when the second one fails', async () => {
    const { manager, query } = managerFor(async (sparql, layer) => {
      if (secondRound(sparql)) throw new Error('no answer');
      return drafts([...earlier(250), FACT])(sparql, layer);
    });
    await expect(manager.search(QUESTION, { maxResults: 10 })).resolves.toHaveLength(10);
    expect(query).toHaveBeenCalledTimes(4);
  });

  describe('automatic recall', () => {
    const rows = drafts([...earlier(250), FACT]);

    it('answers with the rows of the first round when the second one is slow', async () => {
      vi.spyOn(performance, 'now').mockReturnValue(1_000);
      const { manager, query } = managerFor((sparql, layer) =>
        secondRound(sparql) ? new Promise(() => {}) : rows(sparql, layer));
      const startedAt = Date.now();
      const hits = await manager.searchNarrow(QUESTION, { caller: 'hook' });
      expect(Date.now() - startedAt).toBeLessThan(1_500);
      expect(query).toHaveBeenCalledTimes(4);
      expect(hits).toHaveLength(5);
    }, 3_000);

    it('takes what a quick second round brings', async () => {
      vi.spyOn(performance, 'now').mockReturnValue(1_000);
      const { manager, query } = managerFor(rows);
      const hits = await manager.searchNarrow(QUESTION, { caller: 'hook' });
      expect(query).toHaveBeenCalledTimes(4);
      expect(hits[0].snippet).toBe(FACT);
    });

    it('does not ask a second time after a first round of 60 ms or more', async () => {
      vi.spyOn(performance, 'now').mockReturnValueOnce(1_000).mockReturnValue(1_060);
      const { manager, query } = managerFor(rows);
      await manager.searchNarrow(QUESTION, { caller: 'hook' });
      expect(query).toHaveBeenCalledTimes(3);
    });
  });
});
