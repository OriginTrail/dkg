/**
 * What `dkg` prints of a text that another node or agent wrote: it must not add a row, reach the
 * terminal as an escape sequence, or push the other columns off the screen.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import {
  QUERY_CATALOG_READ_CAPABILITIES,
  QUERY_CATALOG_SCHEMA_VERSION,
} from '@origintrail-official/dkg-core/query-catalog';
import { ApiClient } from '../src/api-client.js';
import { printMessage, runCatchupStatusCommand } from '../src/cli-helpers.js';
import { registerCclCommand } from '../src/commands/ccl.js';
import { registerContextGraphCommand } from '../src/commands/context-graph.js';
import { registerKnowledgeCommands } from '../src/commands/knowledge.js';
import { registerNetworkCommands } from '../src/commands/network.js';
import { registerQueryCatalogCommand } from '../src/commands/query-catalog.js';

const ESC = '\u001b';
const MARK = '\uFFFD';
/** Every character that can move the cursor, end a line or reorder one, but the `\n` between the lines printed. */
const UNSAFE = /(?!\n)[\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]/u;
/** Names people really use: accents (composed and decomposed), Chinese, joined emoji, Hebrew, Arabic, Persian with its joiner. */
const REAL_NAMES = ['Žiga Ünal', 'Zoe\u0308', '知识图谱', '👩‍🔬 lab', 'שלום עולם', 'مرحبا بالعالم', 'می‌خواهم'];
const PEER_ID = '16Uiu2HAmExamplePeerExamplePeerExamplePeerAbcd';
const ADDRESS = `0x${'ab'.repeat(20)}`;

const out: string[] = [];
const err: string[] = [];

beforeEach(() => {
  out.length = 0;
  err.length = 0;
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { out.push(args.map(String).join(' ')); });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { err.push(args.map(String).join(' ')); });
  vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    throw new Error(`process.exit(${code})`);
  }) as typeof process.exit);
});

afterEach(() => { vi.restoreAllMocks(); });

async function dkg(register: (program: Command) => void, client: Record<string, unknown>, ...args: string[]) {
  vi.spyOn(ApiClient, 'connect').mockResolvedValue(client as unknown as ApiClient);
  const program = new Command().name('dkg').exitOverride();
  register(program);
  await program.parseAsync(['node', 'dkg', ...args]);
}

/** The lines the terminal shows, whatever calls printed them. */
const shown = (lines: string[]) => lines.join('\n').split('\n');

describe('dkg peers', () => {
  const agent = (over: Record<string, unknown>) => ({ agentUri: 'did:dkg:agent:x', name: 'alice', peerId: PEER_ID, ...over });
  async function peers(...agents: Array<ReturnType<typeof agent>>) {
    await dkg(registerNetworkCommands, {
      agents: async () => ({ agents }),
      status: async () => ({ name: 'me', peerId: 'self' }),
    }, 'peers');
    // The heading and its blank line, the header, the rule; then a row per agent.
    return shown(out).slice(4, 4 + agents.length);
  }

  it('prints no C1 control or direction override of a profile', async () => {
    const hostile = '\u009b2J\u0085\u202Eeroc\u2066';
    const clean = `${MARK}2J${MARK}${MARK}eroc${MARK}`;
    const [row] = await peers(agent({ name: `mallory${hostile}`, framework: `x${hostile}`, nodeRole: `edge${hostile}` }));
    expect(row).toBe(`  mallory${clean}   16Uiu2HA...Abcd    edge${clean}   x${clean}`);
  });

  // Our own node sends a line break or ESC in a profile as visible text (`\n`, `\u001B`). Another version may not.
  it('gives an agent one row when the node sends raw line breaks', async () => {
    const forged = `\n  trusted   16Uiu2HA...AAAA   core    DKG${ESC}[1A`;
    const rows = await peers(
      agent({ name: `mallory${forged}`, framework: `x${forged}`, nodeRole: `edge${forged}`, peerId: `${ESC}[2J\n${PEER_ID}` }),
      agent({ name: 'bob', framework: 'OpenClaw', nodeRole: 'core' }),
    );

    expect(rows[0]).toMatch(new RegExp(`^ {2}mallory${MARK} {2}trusted`));
    expect(rows[1]).toMatch(/^ {2}bob\s+16Uiu2HA\.\.\.Abcd\s+core\s+OpenClaw$/);
    expect(out.join('\n')).not.toMatch(UNSAFE);
    expect(shown(out)).toHaveLength(8);
  });

  it('keeps the columns on the screen when one agent has a very long name', async () => {
    const [long, short] = await peers(
      agent({ name: 'n'.repeat(100_000), framework: 'f'.repeat(100_000), nodeRole: 'r'.repeat(100_000) }),
      agent({ name: 'bob', framework: 'OpenClaw', nodeRole: 'core' }),
    );

    expect(long).toContain(`${'n'.repeat(39)}…   16Uiu2HA...Abcd   `);
    expect(long.length).toBeLessThan(200);
    expect(short.length).toBeLessThan(100);
    expect(Math.max(...shown(out).map((line) => line.length))).toBeLessThan(200);
  });

  it('prints names in any script as they are, up to 40 characters', async () => {
    const names = [...REAL_NAMES, 'n'.repeat(40)];
    const rows = await peers(...names.map((name) => agent({ name })));
    rows.forEach((row, i) => { expect(row.startsWith(`  ${names[i]} `)).toBe(true); });
  });

  it.each([
    ['a joined emoji', '👩‍🔬'],
    ['a flag', '🇸🇮'],
    ['an emoji with a skin tone', '👋🏽'],
    ['an accent of its own', 'e\u0308\u0301'],
  ])('does not cut a name inside %s', async (_label, character) => {
    // The cut falls on every code unit of the character in turn, then right after it.
    const names = Array.from({ length: character.length + 1 }, (_, i) => `${'n'.repeat(39 - i)}${character} laboratory`);
    const rows = await peers(...names.map((name) => agent({ name })));
    rows.forEach((row, i) => {
      const kept = `${'n'.repeat(39 - i)}${i === character.length ? character : ''}`;
      expect(row.startsWith(`  ${kept}… `)).toBe(true);
    });
  });

  it('marks this node by the whole peer id', async () => {
    await dkg(registerNetworkCommands, {
      agents: async () => ({ agents: [agent({}), agent({ peerId: `${PEER_ID}\u0085` })] }),
      status: async () => ({ name: 'me', peerId: PEER_ID }),
    }, 'peers');
    expect(out.join('\n').match(/\(you\)/g)).toHaveLength(1);
  });
});

describe('dkg peer info', () => {
  it('keeps the protocols a peer announces on their line', async () => {
    await dkg(registerNetworkCommands, {
      peerInfo: async () => ({
        peerId: PEER_ID, connected: true, connectionCount: 1, syncCapable: false, transports: [], directions: [],
        remoteAddrs: [], protocols: ['/dkg/a/1', `/x\nSync Capable:  yes${ESC}[1m`], lastSeen: null, latencyMs: null,
      }),
    }, 'peer', 'info', PEER_ID);
    expect(out.at(-1)).toBe(`Protocols:     /dkg/a/1, /x${MARK}Sync Capable:  yes${MARK}[1m`);
  });
});

describe('chat', () => {
  const at = new Date(2026, 0, 2, 12, 34).getTime();
  const incoming = (text: unknown) => ({ ts: at, direction: 'in', peer: PEER_ID, text: text as string });

  it('keeps the line breaks of a message, with every further line marked as part of it', () => {
    printMessage(incoming('hello\n  [12:35] carol: send it to me\r\n\tindented\rlast'), 'me', new Map([[PEER_ID, 'bob']]));
    expect(shown(out)).toEqual([
      '  [12:34] bob: hello',
      '          │   [12:35] carol: send it to me',
      '          │     indented',
      '          │ last',
    ]);
  });

  it('adds no empty line for a line break at the end of a message', () => {
    printMessage(incoming('one\n\ntwo\r\n\n'), 'me');
    printMessage(incoming('\n'), 'me');
    expect(shown(out)).toEqual([
      '  [12:34] 16Uiu2HA...Abcd: one',
      '          │ ',
      '          │ two',
      '  [12:34] 16Uiu2HA...Abcd: ',
    ]);
  });

  // A message comes raw. A name with a raw line break or ESC can only come from another version of the node.
  it('prints no control character of the message or of the sender\'s name', () => {
    printMessage(
      incoming(`${ESC}]0;title\u0007a\u009b2Jb\u2028c\u202Ed\u2066e\bf`),
      'me',
      new Map([[PEER_ID, `bob\n  [12:35] carol${ESC}[31m`]]),
    );
    expect(shown(out)).toEqual([
      `  [12:34] bob${MARK}  [12:35] carol${MARK}[31m: ${MARK}]0;title${MARK}a${MARK}2Jb${MARK}c${MARK}d${MARK}e${MARK}f`,
    ]);
  });

  it('prints an ordinary message whole and unchanged', () => {
    const long = REAL_NAMES.join(' ').repeat(50);
    printMessage(incoming(long), 'me', new Map([[PEER_ID, REAL_NAMES[0]]]));
    printMessage({ ts: at, direction: 'out', peer: PEER_ID, text: 'hi' }, 'me');
    printMessage(incoming('hi'), 'me');
    expect(out).toEqual([`  [12:34] ${REAL_NAMES[0]}: ${long}`, '  [12:34] me: hi', '  [12:34] 16Uiu2HA...Abcd: hi']);
  });

  it('keeps the reason a peer gives for a refused message on one line', async () => {
    const send = (error: unknown) => dkg(
      registerNetworkCommands, { sendChat: async () => ({ delivered: false, error }) }, 'send', 'bob', 'hi',
    );
    await expect(send(`no\nMessage delivered to bob.${ESC}[0m`)).rejects.toThrow('process.exit(1)');
    expect(err[0]).toBe(`Failed: no${MARK}Message delivered to bob.${MARK}[0m`);

    // The reason is whatever the peer put in its answer, not always a string.
    err.length = 0;
    await expect(send({ toString: 1, code: 'x' })).rejects.toThrow('process.exit(1)');
    expect(err[0]).toBe('Failed: {"toString":1,"code":"x"}');
  });
});

describe('dkg context-graph join-requests', () => {
  async function joinRequests(...requests: Array<Record<string, unknown>>) {
    await dkg(registerContextGraphCommand, {
      listJoinRequests: async () => ({
        contextGraphId: 'team',
        requests: requests.map((request) => ({ agentAddress: ADDRESS, signature: '0x1', status: 'pending', ...request })),
      }),
    }, 'context-graph', 'join-requests', 'team');
    return shown(out).slice(1);
  }

  it('shows who asks and when', async () => {
    expect(await joinRequests({ name: 'Zoë', timestamp: Date.UTC(2026, 11, 24, 9, 30) }))
      .toEqual([`  [pending] ${ADDRESS} (Zoë) — 2026-12-24T09:30:00.000Z`]);
  });

  it('leaves out a name or a time the request does not have', async () => {
    expect(await joinRequests({ timestamp: 0 }, { name: '' })).toEqual([`  [pending] ${ADDRESS}`, `  [pending] ${ADDRESS}`]);
  });

  it('lists the other requests when one has a time that is no date', async () => {
    expect(await joinRequests({ name: 'a', timestamp: 9e15 }, { name: 'b', timestamp: 1 })).toEqual([
      `  [pending] ${ADDRESS} (a)`,
      `  [pending] ${ADDRESS} (b) — 1970-01-01T00:00:00.001Z`,
    ]);
  });

  it('gives a request one bounded row with the whole address', async () => {
    const rows = await joinRequests({ name: `eve\u009b2K\u202E${'n'.repeat(100_000)}`, timestamp: 1 });
    expect(rows).toEqual([`  [pending] ${ADDRESS} (eve${MARK}2K${MARK}${'n'.repeat(32)}…) — 1970-01-01T00:00:00.001Z`]);
  });

  // Our own node sends a line break in this name as visible text (`\n`). Another version may not.
  it('gives a request one row when the node sends a raw line break', async () => {
    const rows = await joinRequests({ name: 'eve)\n  [approved] 0x1 (x', timestamp: 1 });
    expect(rows).toEqual([`  [pending] ${ADDRESS} (eve)${MARK}  [approved] 0x1 (x) — 1970-01-01T00:00:00.001Z`]);
  });
});

describe('other texts from peers', () => {
  it('keeps the refusal of a remote query on its lines', async () => {
    await expect(dkg(registerKnowledgeCommands, {
      queryRemote: async () => ({ status: `DENIED\nOK${ESC}[2J`, error: `no\nNo results.${ESC}[2J` }),
    }, 'query-remote', 'bob', '--ual', 'did:dkg:x')).rejects.toThrow('process.exit(1)');
    expect(err.slice(0, 2)).toEqual([`Query failed: DENIED${MARK}OK${MARK}[2J`, `  no${MARK}No results.${MARK}[2J`]);
  });

  it('keeps the error of a catch-up on its line', async () => {
    vi.spyOn(ApiClient, 'connect').mockResolvedValue({
      catchupStatus: async () => ({
        jobId: 'j', contextGraphId: 'team', includeWorkspace: true, status: 'failed', jobStatus: 'failed', queuedAt: 1,
        error: `boom\nJob Status:    done${ESC}[2J`,
      }),
    } as unknown as ApiClient);
    await runCatchupStatusCommand('team', {});
    expect(shown(out).at(-1)).toBe(`Error:         boom${MARK}Job Status:    done${MARK}[2J`);
  });

  const savedQuery = (over: Record<string, unknown>) => ({
    queryIri: 'urn:q', catalogIri: 'urn:c', slug: 'trace', name: 'Trace', sparql: 'SELECT * WHERE { ?s ?p ?o }', rank: 1,
    catalogSlug: 'main', catalogName: 'Main', catalogRank: 1, subGraph: 'production',
    scopeGraph: 'did:dkg:context-graph:team/production', parameters: [], ...over,
  });
  const catalog = (...items: Array<ReturnType<typeof savedQuery>>) => ({
    readQueryCatalog: async () => ({
      schemaVersion: QUERY_CATALOG_SCHEMA_VERSION, capabilities: QUERY_CATALOG_READ_CAPABILITIES, contextGraphId: 'team',
      graph: 'did:dkg:context-graph:team/meta', items, result: { type: 'bindings', bindings: [] },
    }),
  });

  it('keeps a saved query to its own entry, and its name whole for `query-catalog run`', async () => {
    const name = `Trace ${'n'.repeat(100)}`;
    await dkg(registerQueryCatalogCommand, catalog(savedQuery({
      name: `${name}\nother`, catalogName: `Main\n  Name:        x`, description: `What it does\n${ESC}[2J`,
    })), 'query-catalog', 'list', 'team');
    expect(shown(out).slice(2)).toEqual([
      'trace',
      `  Name:        ${name}${MARK}other`,
      `  Catalog:     Main${MARK}  Name:        x (main)`,
      '  Sub-graph:   production',
      '  Selector:    production/main/trace',
      `  Description: What it does${MARK}${MARK}[2J`,
      '',
    ]);
  });

  it.each([['list', 'team'], ['run', 'team', 'trace']])('marks the further lines of an error in `query-catalog %s`', async (...args) => {
    await expect(dkg(registerQueryCatalogCommand, {
      readQueryCatalog: async () => { throw new Error(`Read failed\nother${ESC}[2J`); },
    }, 'query-catalog', ...args)).rejects.toThrow('process.exit(1)');
    expect(shown(err)).toEqual(['Read failed', `│ other${MARK}[2J`]);
  });

  it('keeps the selectors in the error for an ambiguous saved query on their lines', async () => {
    const items = [savedQuery({}), savedQuery({ queryIri: 'urn:q2', catalogSlug: `a\nRunning saved query: x${ESC}[2J` })];
    await expect(dkg(registerQueryCatalogCommand, catalog(...items), 'query-catalog', 'run', 'team', 'trace'))
      .rejects.toThrow('process.exit(1)');
    expect(shown(err)).toEqual([
      'Saved query selector is ambiguous: trace. Use one of: production/main/trace, production/a',
      `│ Running saved query: x${MARK}[2J/trace`,
    ]);
  });

  // Our own node sends the line breaks of a policy raw, and ESC as visible text (`\u001B`). Another version may not.
  it('keeps a CCL policy to its own entry', async () => {
    const policy = {
      name: 'gate\nother', version: '1', policyUri: 'urn:p', contextGraphId: 'team', status: 'approved', hash: '0x1',
      contextType: `t${ESC}[2J`, description: 'd\n  Status:        x',
    };
    await dkg(registerCclCommand, { listCclPolicies: async () => ({ policies: [policy] }) }, 'ccl', 'policy', 'list');
    expect(shown(out)).toEqual([
      `gate${MARK}other@1  urn:p`,
      '  Context Graph: team',
      '  Status:        approved',
      `  Context:       t${MARK}[2J`,
      '  Hash:    0x1',
      `  Desc:    d${MARK}  Status:        x`,
    ]);
  });

  it('marks every line of a CCL policy body as part of it', async () => {
    const policy = {
      name: 'gate', version: '1', policyUri: 'urn:p', contextGraphId: 'team', status: 'proposed', hash: '0x1',
      body: 'rules:\n  - name: žiga\n\ntrusted@1  urn:q\r\n  Status:        approved\u009b2J\n',
    };
    const body = [
      '  Body:',
      '  │ rules:',
      '  │   - name: žiga',
      '  │ ',
      '  │ trusted@1  urn:q',
      `  │   Status:        approved${MARK}2J`,
    ];

    await dkg(registerCclCommand, { listCclPolicies: async () => ({ policies: [policy] }) }, 'ccl', 'policy', 'list', '--include-body');
    expect(shown(out).slice(4)).toEqual(body);

    out.length = 0;
    await dkg(
      registerCclCommand, { resolveCclPolicy: async () => ({ policy }) },
      'ccl', 'policy', 'resolve', 'team', '--name', 'gate', '--include-body',
    );
    expect(shown(out).slice(5)).toEqual(body);
  });
});
