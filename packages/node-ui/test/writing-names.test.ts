// Core Node and Edge Node name the role a node performs, so both words keep their
// capitals in anything a person reads (DESIGN.md, Type and Writing). A role value after a
// label that already says node is just Core or Edge. Comments and role values in code are fine.
import { describe, expect, it } from 'vitest';
import { read, tsxFiles, where } from './helpers/source.js';
import { shownLines } from './helpers/visible-text.js';

const withoutComments = (source: string) => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/^\s*\/\/.*$/gm, '');

/** Wrongly cased role names in running text: "Edge node", "core Node", "runs as Core", "core-first", a raw `{role}` after "Node role:". */
export const lowerCaseRoles = (source: string) => [
  ...source.matchAll(/\b(?:edge|core) [Nn]odes?\b|\b(?:Edge|Core) nodes?\b|\bruns as (?:an? )?(?:Edge|Core)\b(?! Nodes?\b)|[>'"`\s]core-first\b|Node role: \{role\}|nodeRole \?\? /g),
].map((m) => m[0].trim());

describe('Core Node and Edge Node', () => {
  it('finds lower-case role names', () => {
    expect(lowerCaseRoles('<p>The edge node shares</p>')).toEqual(['edge node']);
    expect(lowerCaseRoles('<p>The Edge node shares</p>')).toEqual(['Edge node']);
    expect(lowerCaseRoles('<p>Sellers are Core nodes</p>')).toEqual(['Core nodes']);
    expect(lowerCaseRoles('<p>This node runs as Edge: it can buy</p>')).toEqual(['runs as Edge']);
    expect(lowerCaseRoles('<p>This node runs as a Core Node</p>')).toEqual([]);
    expect(lowerCaseRoles('<div>core-first pulls</div>')).toEqual(['>core-first']);
    expect(lowerCaseRoles('<p>The Edge Node and the Core Nodes</p>')).toEqual([]);
    expect(lowerCaseRoles('<span>Node role: Core</span>')).toEqual([]);
    expect(lowerCaseRoles("<td>{a.nodeRole ?? '—'}</td>")).toEqual(['nodeRole ??']);
  });

  it('are capitalised in UI text', () => {
    // The shown text the word check reads (helpers/visible-text.ts), the Marketplace's text table included,
    // and the .tsx source, which also holds the code patterns a role can leak through (`nodeRole ?? `).
    const inText = shownLines.flatMap((line) => lowerCaseRoles(line.text).map((hit) => `${line.where}: ${hit}`));
    const inSource = tsxFiles.flatMap((f) => lowerCaseRoles(withoutComments(read(f))).map((hit) => `${where(f)}: ${hit}`));
    expect([...inText, ...inSource]).toEqual([]);
  });
});
