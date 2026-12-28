import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { ApiClient } from '../src/api-client.js';
import { registerContextGraphCommand } from '../src/commands/context-graph.js';
import {
  contextGraphAccess,
  contextGraphDisplayName,
  formatContextGraphInfo,
  formatContextGraphListTable,
  type ContextGraphListRowView,
} from '../src/context-graph-list-format.js';

const PRIVATE_HASH = '0x' + 'a1'.repeat(32);
const PUBLIC_HASH = '0x' + 'b2'.repeat(32);
const INACTIVE_HASH = '0x' + 'c3'.repeat(32);
const OWNER = '0x64529c023d853371228923b4fda5fb22f929bf51';

function chainRow(
  id: string,
  hash: string,
  facts: Partial<NonNullable<ContextGraphListRowView['onChain']>>,
): ContextGraphListRowView {
  return {
    id: hash,
    uri: `did:dkg:context-graph:${hash}`,
    name: hash,
    isSystem: false,
    subscribed: false,
    synced: false,
    onChainId: id,
    nameKnown: false,
    onChain: {
      id,
      access: 'public',
      publishPolicy: 'open',
      publishAuthority: null,
      owner: OWNER,
      createdAt: '2026-09-04T10:11:12.000Z',
      active: true,
      nameHash: hash,
      observedAtBlock: 51_682_578,
      ...facts,
    },
  };
}

/** What a fresh Base node lists after enumeration: #31/#32 private, #33 public. */
const ROWS: ContextGraphListRowView[] = [
  chainRow('33', PUBLIC_HASH, { access: 'public', publishPolicy: 'curated' }),
  chainRow('31', PRIVATE_HASH, { access: 'private', publishPolicy: 'curated' }),
  chainRow('5', INACTIVE_HASH, { active: false, createdAt: '2026-08-01T00:00:00.000Z' }),
  {
    id: 'agents',
    uri: 'did:dkg:context-graph:agents',
    name: 'Agents',
    isSystem: true,
    subscribed: true,
    synced: true,
  },
  {
    id: 'my-research',
    uri: 'did:dkg:context-graph:my-research',
    name: 'My research',
    isSystem: false,
    subscribed: true,
    synced: true,
    accessPolicy: 'private',
    creator: 'did:dkg:agent:0x1111111111111111111111111111111111111111',
    createdAt: '"2026-09-20T08:00:00Z"',
    onChainId: '32',
    nameKnown: true,
    onChain: {
      id: '32',
      access: 'private',
      publishPolicy: 'curated',
      publishAuthority: OWNER,
      owner: OWNER,
      createdAt: '2026-09-20T08:00:01.000Z',
      active: true,
      nameHash: '0x' + 'd4'.repeat(32),
    },
  },
  {
    id: 'draft-local',
    name: 'Draft',
    isSystem: false,
    subscribed: true,
    synced: false,
  },
];

/**
 * A graph whose every text field was written by someone who wants a second row. Our own node sends the line
 * breaks of a name and a description raw, and ESC as visible text (`\u001B`). Another version may not.
 */
const FORGED = '\n  #1  public  open  \u001b[2J';
const HOSTILE: ContextGraphListRowView = {
  id: `hostile${FORGED}`,
  uri: `did:dkg:context-graph:hostile${FORGED}`,
  name: `Hostile${FORGED}`,
  description: `First\n  Owner:          me\u001b[2J`,
  isSystem: false,
  creator: `x${FORGED}`,
  createdAt: `2026-09-20${FORGED}`,
};

describe('context graph list formatting', () => {
  const hash = `0x${'a'.repeat(64)}`;
  const chain = (nameHash: string) => chainRow('1', nameHash, {}).onChain;
  const names: Array<{ label: string; row: Partial<ContextGraphListRowView>; expected: string | null }> = [
    { label: 'ordinary same-name graph', row: { id: 'team', name: 'team' }, expected: 'team' },
    { label: 'explicit known name', row: { name: 'team', nameKnown: true }, expected: 'team' },
    { label: 'explicit unknown name', row: { name: 'stale', nameKnown: false }, expected: null },
    { label: 'missing name', row: { name: undefined }, expected: null },
    { label: 'blank name', row: { name: ' ' }, expected: ' ' },
    { label: 'empty name', row: { name: '' }, expected: '' },
    { label: 'known blank name', row: { name: ' ', nameKnown: true }, expected: ' ' },
    { label: 'legacy hash ID without chain provenance', row: { id: hash, name: hash }, expected: hash },
    { label: 'legacy chain hash', row: { name: hash, onChain: chain(hash) }, expected: null },
    { label: 'known flag does not override chain provenance', row: { id: hash, name: hash, nameKnown: true, onChain: chain(hash) }, expected: null },
    { label: 'uppercase name against canonical chain hash', row: { name: hash.toUpperCase(), onChain: chain(hash) }, expected: null },
    { label: 'noncanonical chain hash stays distinct', row: { name: hash, onChain: chain(hash.toUpperCase()) }, expected: hash },
    { label: 'different chain provenance', row: { name: hash, onChain: chain(`0x${'b'.repeat(64)}`) }, expected: hash },
  ];
  it.each(names)('preserves CLI name compatibility: $label', ({ row, expected }) => {
    expect(contextGraphDisplayName({ id: 'team', name: 'team', isSystem: false, ...row })).toBe(expected);
  });

  it('leads with what a user needs to choose a graph and keeps the full id last', () => {
    const lines = formatContextGraphListTable(ROWS);
    const [header, rule, ...body] = lines;

    expect(header).toMatch(/^ {2}#\s+Access\s+Publish\s+Created\s+Owner\s+State\s+Local\s+Name\s+ID$/);
    expect(rule).toMatch(/^ {2}─+$/);
    // System graphs first, then on-chain ids ascending, then local-only rows.
    expect(body.slice(0, 6).map((line) => line.trim().split(/\s+/)[0])).toEqual(
      ['—', '#5', '#31', '#32', '#33', '—'],
    );
    const row31 = body.find((line) => line.includes('#31'))!;
    expect(row31).toMatch(/#31\s+private\s+curated\s+2026-09-04\s+0x6452…bf51\s+active\s+—\s+—\s+0x(a1){32}$/);
    const row33 = body.find((line) => line.includes('#33'))!;
    expect(row33).toMatch(/#33\s+public\s+curated\s+2026-09-04\s+0x6452…bf51\s+active\s+—\s+—\s+0x(b2){32}$/);
    const row5 = body.find((line) => line.includes('#5 '))!;
    expect(row5).toMatch(/#5\s+public\s+open\s+2026-08-01\s+0x6452…bf51\s+inactive/);
    const own = body.find((line) => line.includes('my-research'))!;
    expect(own).toMatch(/#32\s+private\s+curated\s+2026-09-20\s+0x6452…bf51\s+active\s+synced\s+My research\s+my-research$/);
    const system = body.find((line) => line.includes('agents'))!;
    expect(system).toMatch(/system\s+—\s+—\s+—\s+—\s+synced\s+Agents\s+agents$/);
    const draft = body.find((line) => line.includes('draft-local'))!;
    expect(draft).toMatch(/—\s+—\s+—\s+—\s+—\s+—\s+subscribed\s+Draft\s+draft-local$/);

    expect(lines.slice(-2)).toEqual([
      '  6 context graph(s): 2 public, 2 private',
      '  3 known only by on-chain name hash (Name —). A public one can be subscribed by its ID or its '
        + 'on-chain number (`dkg subscribe <ID>` or `dkg subscribe <n>`); the node then resolves and verifies its name.',
    ]);
  });

  it('prints the empty-state line', () => {
    expect(formatContextGraphListTable([])).toEqual(['No context graphs registered yet.']);
  });

  it('never shows a hash as a name, even from a daemon that predates nameKnown', () => {
    const legacy = { ...chainRow('7', PUBLIC_HASH, {}), nameKnown: undefined };
    expect(contextGraphDisplayName(legacy)).toBeNull();
    // A cleartext id that merely looks like a hash is still a name.
    expect(contextGraphDisplayName({ id: PUBLIC_HASH, name: PUBLIC_HASH, isSystem: false })).toBe(PUBLIC_HASH);
    expect(contextGraphAccess({ id: 'x', name: 'x', isSystem: false, accessPolicy: '"Public"' })).toBe('public');
    expect(contextGraphAccess({ id: 'x', name: 'x', isSystem: false, accessPolicy: 'curated' })).toBe('—');
    expect(contextGraphAccess({
      ...chainRow('7', PUBLIC_HASH, { access: 'unknown' }),
      accessPolicy: 'private',
    })).toBe('private');
  });

  it('shortens long non-address creators', () => {
    const lines = formatContextGraphListTable([{
      id: 'peer-created',
      name: 'Peer created',
      isSystem: false,
      creator: 'did:dkg:agent:12D3KooWJ8nChMe3yU5gL9xPBGyAqzYqf9Xp3dQnJ3c8fW7aZ1bC',
    }]);
    expect(lines[2]).toContain('did:dkg:agen…fW7aZ1bC');
  });

  it('gives a graph one row, whatever its metadata says', () => {
    const lines = formatContextGraphListTable([HOSTILE, ROWS[4]!]);
    // Header, rule, the two rows, a blank line and the count.
    expect(lines.join('\n').split('\n')).toHaveLength(6);
    expect(lines.join('')).not.toContain('\u001b');
    expect(lines[3]).toContain('Hostile\uFFFD  #1  public  open  \uFFFD[2J  hostile\uFFFD  #1');
  });

  it('shortens a very long name and keeps every id whole', () => {
    const prefixed = `${OWNER}/${'research-'.repeat(20)}`;
    const lines = formatContextGraphListTable([
      { id: prefixed, name: 'n'.repeat(100_000), isSystem: false },
      { id: 'named-by-id', name: prefixed, isSystem: false },
    ]);
    expect(lines[2]!.endsWith(`  ${'n'.repeat(39)}…  ${prefixed}`)).toBe(true);
    expect(lines[3]!.endsWith(`  ${prefixed.slice(0, 39)}…  named-by-id`)).toBe(true);
    expect(Math.max(...lines.map((line) => line.length))).toBeLessThan(400);
  });

  it.each(['Žiga Ünal', '知识图谱', '👩‍🔬 lab', 'שלום עולם', 'مرحبا', 'می‌خواهم', 'n'.repeat(40)])('prints the name %s as it is', (name) => {
    const row = { id: 'named', name, isSystem: false, description: name };
    expect(formatContextGraphListTable([row])[2]!.endsWith(`  ${name}  named`)).toBe(true);
    expect(formatContextGraphInfo(row)).toEqual(expect.arrayContaining([`  Name:           ${name}`, `  Description:    ${name}`]));
  });

  it('keeps every field of info on its line, and marks the further lines of a description', () => {
    expect(formatContextGraphInfo(HOSTILE).join('\n').split('\n')).toEqual([
      '  ID:             hostile\uFFFD  #1  public  open  \uFFFD[2J',
      '  URI:            did:dkg:context-graph:hostile\uFFFD  #1  public  open  \uFFFD[2J',
      '  Name:           Hostile\uFFFD  #1  public  open  \uFFFD[2J',
      '  Description:    First',
      '                  │   Owner:          me\uFFFD[2J',
      '  Type:           user',
      '  Access:         —',
      '  Local:          —',
      '  Creator:        x\uFFFD  #1  public  open  \uFFFD[2J',
      '  Created:        2026-09-20\uFFFD  #1  public  open  \uFFFD[2J',
    ]);
  });

  it('shows in info the whole of a name that the list shortens', () => {
    const row = { id: 'long', name: 'n'.repeat(256), isSystem: false };
    expect(formatContextGraphInfo(row)).toContain(`  Name:           ${row.name}`);
    expect(formatContextGraphInfo({ ...row, name: 'n'.repeat(100_000) })).toContain(`  Name:           ${'n'.repeat(255)}…`);
  });

  it('renders info with chain facts, and without them for local graphs', () => {
    const info = formatContextGraphInfo(ROWS.find((row) => row.id === PRIVATE_HASH)!);
    expect(info).toEqual([
      `  ID:             ${PRIVATE_HASH}`,
      `  URI:            did:dkg:context-graph:${PRIVATE_HASH}`,
      '  Name:           — (known only by its on-chain name hash)',
      '  Description:    —',
      '  Type:           user',
      '  Access:         private',
      '  Local:          —',
      '  On-chain id:    31',
      '  Publish policy: curated',
      `  Owner:          ${OWNER}`,
      '  Created:        2026-09-04T10:11:12.000Z',
      '  State:          active',
      `  Name hash:      ${PRIVATE_HASH}`,
    ]);
    expect(formatContextGraphInfo(ROWS.find((row) => row.id === 'my-research')!))
      .toContain(`  Publish policy: curated (authority ${OWNER})`);
    const optedOut = formatContextGraphInfo({ ...chainRow('9', PUBLIC_HASH, { nameHash: null }) });
    expect(optedOut).toContain('  Name hash:      — (opted out)');
    expect(formatContextGraphInfo(ROWS.find((row) => row.id === 'draft-local')!)).toEqual([
      '  ID:             draft-local',
      '  Name:           Draft',
      '  Description:    —',
      '  Type:           user',
      '  Access:         —',
      '  Local:          subscribed',
      '  Creator:        —',
      '  Created:        —',
    ]);
  });
});

function commandProgram(): Command {
  const program = new Command().name('dkg');
  program.exitOverride();
  registerContextGraphCommand(program);
  return program;
}

describe('dkg context-graph list / info', () => {
  const logLines: string[] = [];
  const errorLines: string[] = [];

  beforeEach(() => {
    logLines.length = 0;
    errorLines.length = 0;
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logLines.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errorLines.push(args.map(String).join(' '));
    });
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit);
    vi.spyOn(ApiClient, 'connect').mockResolvedValue({
      listContextGraphs: vi.fn().mockResolvedValue({ contextGraphs: ROWS }),
    } as unknown as ApiClient);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prints the readable table', async () => {
    await commandProgram().parseAsync(['node', 'dkg', 'context-graph', 'list']);
    expect(logLines).toEqual(formatContextGraphListTable(ROWS));
  });

  it('prints the raw rows with --json', async () => {
    await commandProgram().parseAsync(['node', 'dkg', 'context-graph', 'list', '--json']);
    expect(JSON.parse(logLines.join('\n'))).toEqual(ROWS);
  });

  it('leaves the texts in --json as the node sent them', async () => {
    vi.spyOn(ApiClient, 'connect').mockResolvedValue({
      listContextGraphs: vi.fn().mockResolvedValue({ contextGraphs: [HOSTILE] }),
    } as unknown as ApiClient);
    await commandProgram().parseAsync(['node', 'dkg', 'context-graph', 'list', '--json']);
    expect(logLines).toEqual([JSON.stringify([HOSTILE], null, 2)]);
  });

  it('finds a graph for info by its id or by its on-chain id', async () => {
    await commandProgram().parseAsync(['node', 'dkg', 'context-graph', 'info', '#31']);
    expect(logLines).toEqual(formatContextGraphInfo(ROWS.find((row) => row.id === PRIVATE_HASH)!));

    logLines.length = 0;
    await commandProgram().parseAsync(['node', 'dkg', 'context-graph', 'info', '32']);
    expect(logLines[0]).toBe('  ID:             my-research');

    logLines.length = 0;
    await commandProgram().parseAsync(['node', 'dkg', 'context-graph', 'info', 'draft-local']);
    expect(logLines[0]).toBe('  ID:             draft-local');
  });

  it('exits non-zero for an unknown graph', async () => {
    await expect(commandProgram().parseAsync(['node', 'dkg', 'context-graph', 'info', '#99']))
      .rejects.toThrow('process.exit(1)');
    expect(errorLines[0]).toBe('Context graph "#99" not found.');
    await expect(commandProgram().parseAsync(['node', 'dkg', 'context-graph', 'info', 'nope']))
      .rejects.toThrow('process.exit(1)');
  });

  it('reports a daemon failure', async () => {
    vi.spyOn(ApiClient, 'connect').mockRejectedValue(new Error('daemon not running'));
    await expect(commandProgram().parseAsync(['node', 'dkg', 'context-graph', 'list']))
      .rejects.toThrow('process.exit(1)');
    expect(errorLines).toEqual(['daemon not running']);
    await expect(commandProgram().parseAsync(['node', 'dkg', 'context-graph', 'info', '#31']))
      .rejects.toThrow('process.exit(1)');
  });
});

describe('dkg context-graph register', () => {
  const AUTHOR = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
  const OTHER = '0x2546BcD3c84621e976D8185a91A922aE77ECEc30';
  const logLines: string[] = [];
  let registerContextGraph: ReturnType<typeof vi.fn>;
  let list: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    logLines.length = 0;
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logLines.push(args.map(String).join(' '));
    });
    registerContextGraph = vi.fn().mockResolvedValue({ registered: 'team', onChainId: '7' });
    list = vi.fn().mockResolvedValue({ onChainId: '7', publishers: [AUTHOR, OTHER] });
    vi.spyOn(ApiClient, 'connect').mockResolvedValue({ registerContextGraph, publishers: { list } } as unknown as ApiClient);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends each --publisher (OT-RFC-76) and prints the list', async () => {
    await commandProgram().parseAsync([
      'node', 'dkg', 'context-graph', 'register', 'team', '--publisher', AUTHOR, '--publisher', OTHER, '--pca-account-id', '3',
    ]);
    expect(registerContextGraph).toHaveBeenCalledWith('team', expect.objectContaining({ pcaAccountId: '3', publishers: [AUTHOR, OTHER] }));
    expect(logLines).toContain(`  Publishers: ${AUTHOR}, ${OTHER}`);
  });

  it('reports only the active list when a repeated registration requests different publishers', async () => {
    list.mockResolvedValue({ onChainId: '7', publishers: [AUTHOR] });
    for (const key of [AUTHOR, OTHER]) {
      await commandProgram().parseAsync(['node', 'dkg', 'context-graph', 'register', 'team', '--publisher', key]);
    }
    expect(list).toHaveBeenCalledTimes(2);
    expect(logLines.filter((line) => line.includes('Publishers:'))).toEqual(Array(2).fill(`  Publishers: ${AUTHOR}`));
    expect(logLines.join(' ')).not.toContain(OTHER);
  });

  it('preserves registration success without claiming an unverified list', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    list.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce({ onChainId: '8', publishers: [OTHER] });
    for (let i = 0; i < 2; i++) {
      await commandProgram().parseAsync(['node', 'dkg', 'context-graph', 'register', 'team', '--publisher', OTHER]);
    }
    expect(logLines.join(' ')).not.toContain(OTHER);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('dkg context-graph publishers team'));
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('sends no list without --publisher, so the node lists its own keys', async () => {
    await commandProgram().parseAsync(['node', 'dkg', 'context-graph', 'register', 'team']);
    expect(registerContextGraph.mock.calls[0][1]).not.toHaveProperty('publishers');
    expect(list).not.toHaveBeenCalled();
    expect(logLines.some((line) => line.includes('Publishers:'))).toBe(false);
  });
});

describe('dkg context-graph publishers / add-publisher / remove-publisher (OT-RFC-76)', () => {
  const AUTHOR = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
  const OTHER = '0x2546BcD3c84621e976D8185a91A922aE77ECEc30';
  const logLines: string[] = [];
  const errorLines: string[] = [];
  let publishers: { list: ReturnType<typeof vi.fn>; add: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    logLines.length = 0;
    errorLines.length = 0;
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logLines.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errorLines.push(args.map(String).join(' ')); });
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${code})`);
    }) as typeof process.exit);
    publishers = {
      list: vi.fn().mockResolvedValue({ contextGraphId: 'team', onChainId: '7', publishers: [AUTHOR, OTHER] }),
      add: vi.fn().mockResolvedValue({ contextGraphId: 'team', onChainId: '7', publishers: [AUTHOR, OTHER], changed: [OTHER], txHash: '0xfeed' }),
      remove: vi.fn().mockResolvedValue({ contextGraphId: 'team', onChainId: '7', publishers: [], changed: [], txHash: '0xbeef' }),
    };
    vi.spyOn(ApiClient, 'connect').mockResolvedValue({ publishers } as unknown as ApiClient);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const run = (...args: string[]) => commandProgram().parseAsync(['node', 'dkg', 'context-graph', ...args]);

  it('prints the list, and says when it is empty', async () => {
    await run('publishers', 'team');
    expect(publishers.list).toHaveBeenCalledWith('team');
    expect(logLines).toEqual(['Publishers of "team" (on-chain id 7):', `  ${AUTHOR}`, `  ${OTHER}`]);
    publishers.list.mockResolvedValueOnce({ contextGraphId: 'team', onChainId: '7', publishers: [] });
    logLines.length = 0;
    await run('publishers', 'team');
    expect(logLines).toEqual(['"team" lists no publishers: nobody can publish into it while it is curated.']);
  });

  it('adds each --publisher and prints the change and the list after it', async () => {
    await run('add-publisher', 'team', '--publisher', AUTHOR, '--publisher', OTHER);
    expect(publishers.add).toHaveBeenCalledWith('team', [AUTHOR, OTHER]);
    expect(logLines).toEqual([`Added: ${OTHER}`, '  Transaction: 0xfeed', `  Publishers at receipt block:  ${AUTHOR}, ${OTHER}`]);
  });

  it('reports an unchanged list and distinguishes an empty list from an unavailable one', async () => {
    await run('remove-publisher', 'team', '--publisher', AUTHOR);
    expect(publishers.remove).toHaveBeenCalledWith('team', [AUTHOR]);
    expect(logLines).toEqual([
      'No publisher keys changed.',
      '  Transaction: 0xbeef',
      '  Publishers at receipt block:  (none)',
    ]);
    publishers.add.mockResolvedValueOnce({ contextGraphId: 'team', onChainId: '7', publishers: null, changed: [AUTHOR], txHash: '0xabc' });
    logLines.length = 0;
    await run('add-publisher', 'team', '--publisher', AUTHOR);
    expect(logLines).toEqual([`Added: ${AUTHOR}`, '  Transaction: 0xabc', expect.stringContaining('list unavailable')]);
  });

  it('exits non-zero without a key, and on a refusal', async () => {
    await expect(run('add-publisher', 'team')).rejects.toThrow('process.exit(1)');
    expect(errorLines).toEqual(['Name at least one key with --publisher <address>.']);
    expect(publishers.add).not.toHaveBeenCalled();
    publishers.list.mockRejectedValueOnce(new Error('not registered on-chain'));
    await expect(run('publishers', 'team')).rejects.toThrow('process.exit(1)');
    expect(errorLines[1]).toBe('not registered on-chain');
  });
});
