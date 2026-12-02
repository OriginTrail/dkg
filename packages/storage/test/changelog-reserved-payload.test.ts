// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { ChangelogStore, OxigraphStore } from '../src/index.js';

it.each([
  '"See <urn:dkg:changelog>"',
  "'See <urn:dkg:changelog>'",
  '"""See\n<urn:dkg:changelog>"""',
  "'''See\n<urn:dkg:changelog>'''",
  '"quoted \\"<urn:dkg:changelog>\\""',
])('stores reserved IRI text as a literal payload: %s', async literal => {
  const raw = new OxigraphStore(); const log = new ChangelogStore(raw);
  try {
    await log.update(`INSERT DATA { GRAPH <urn:public:meta> { <urn:description> <urn:text> ${literal} } }`, { touchedGraphs: ['urn:public:meta'] });
    expect(await raw.countQuads('urn:public:meta')).toBe(1);
    expect(await log.headSeq()).toBe(1);
  } finally { await raw.close(); }
});

it('ignores a reserved IRI in a comment but rejects an actual target after that comment through both update entry points', async () => {
  const raw = new OxigraphStore(); const log = new ChangelogStore(raw);
  try {
    await log.update('# Reference <urn:dkg:changelog>\nINSERT DATA { GRAPH <urn:public:meta> { <urn:s> <urn:p> "ok" } }', { touchedGraphs: ['urn:public:meta'] });
    const update = vi.spyOn(raw, 'update');
    for (const target of ['urn:dkg:changelog', 'urn:dkg:change\\u006cog']) {
      const request = `# allowed comment <urn:dkg:changelog>\nINSERT DATA { GRAPH <${target}> { <urn:s> <urn:p> "bad" } }`;
      await expect(log.update(request)).rejects.toThrow(/reserved/i);
      await expect(log.query(request)).rejects.toThrow(/reserved/i);
    }
    expect(update).not.toHaveBeenCalled();
    expect(await log.headSeq()).toBe(1);
  } finally { vi.restoreAllMocks(); await raw.close(); }
});

it('refuses an unterminated payload before dispatch rather than guessing whether its reserved IRI is quoted', async () => {
  const raw = new OxigraphStore(); const log = new ChangelogStore(raw);
  const update = vi.spyOn(raw, 'update');
  try {
    await expect(log.update('INSERT DATA { GRAPH <urn:public> { <urn:s> <urn:p> "<urn:dkg:changelog> } }')).rejects.toThrow(/malformed SPARQL/);
    expect(update).not.toHaveBeenCalled();
  } finally { vi.restoreAllMocks(); await raw.close(); }
});


it('rejects escaped reserved targets without any unescaped IRI trigger, through update and query', async () => {
  const raw = new OxigraphStore(); const log = new ChangelogStore(raw);
  const update = vi.spyOn(raw, 'update');
  try {
    for (const target of ['urn:dkg:change\\u006cog', 'urn:dkg:change\\U0000006Cog']) {
      const request = `INSERT DATA { GRAPH <${target}> { <urn:s> <urn:p> "bad" } }`;
      expect(request).not.toContain('<urn:dkg:changelog>');
      await expect(log.update(request)).rejects.toThrow(/reserved/i);
      await expect(log.query(request)).rejects.toThrow(/reserved/i);
    }
    expect(update).not.toHaveBeenCalled();
    expect(await log.headSeq()).toBe(0);
  } finally { vi.restoreAllMocks(); await raw.close(); }
});
