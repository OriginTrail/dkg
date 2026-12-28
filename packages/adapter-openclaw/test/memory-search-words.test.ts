import { readFileSync } from 'node:fs';
import { sparqlString } from '@origintrail-official/dkg-core';
import { describe, expect, it, vi } from 'vitest';
import { DkgMemorySearchManager } from '../src/DkgMemoryPlugin.js';
import { DkgDaemonClient } from '../src/dkg-client.js';

// The same table as the MCP tool's and the Hermes plugin's tests.
const examples: Array<[string, string[]]> = JSON.parse(
  readFileSync(new URL('../../core/test/fixtures/memory-search-words.json', import.meta.url), 'utf8'),
);

function searchWith(rows: Array<Record<string, string>>) {
  const client = new DkgDaemonClient({ baseUrl: 'http://127.0.0.1:1' });
  const query = vi.spyOn(client, 'query').mockImplementation(async (sparql) => ({
    result: { bindings: rows.slice(0, Number(/LIMIT (\d+)/.exec(sparql)![1])) },
  }));
  const manager = new DkgMemorySearchManager({
    client,
    resolver: {
      getSession: () => ({ agentAddress: 'peer-words-test' }),
      getDefaultAgentAddress: () => 'peer-words-test',
      listAvailableContextGraphs: () => [],
    },
  });
  return { manager, query };
}

describe('memory search words', () => {
  it.each(examples)('looks for the words of %j', async (question, words) => {
    const { manager, query } = searchWith([]);
    await manager.search(question);
    if (words.length === 0) {
      expect(query).not.toHaveBeenCalled();
      return;
    }
    const sparql = query.mock.calls[0][0];
    for (const word of words) expect(sparql).toContain(`CONTAINS(LCASE(STR(?text)), ${sparqlString(word)})`);
    expect(sparql.match(/CONTAINS\(/g)).toHaveLength(words.length);
  });

  it('ranks a stored fact first although thirty rows sharing less of the question come before it', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ uri: `urn:other:${i}`, text: `Where the paint order ${i} went is not recorded.` }));
    rows.push({ uri: 'urn:fact', text: 'The harbourlantern is kept where the north quay ends.' });
    const { manager } = searchWith(rows);
    const hits = await manager.searchNarrow('Where is the harbourlantern?');
    expect(hits).toHaveLength(5);
    expect(hits[0].snippet).toContain('north quay');
    expect(hits[0].score).toBe(1);
  });
});
