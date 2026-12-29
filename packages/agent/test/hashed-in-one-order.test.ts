// SPDX-License-Identifier: Apache-2.0

/** Texts are sorted before they are hashed or written to a file. The order must not follow the language of the system. */
import { describe, expect, it } from 'vitest';
import { useSystemLanguage } from '../../../scripts/testing/system-language.js';
import { hashCclFacts, type CclFactTuple } from '../src/ccl-evaluator.js';
import { buildManualCclFacts } from '../src/ccl-fact-resolution.js';
import { computeSwmSenderKeyRecipientRouteHash } from '../src/dkg-agent-swm-state.js';
import { compareEntries, encodeRfc64LegacySwmBoundaryCaptureV1, parseRfc64LegacySwmBoundaryCaptureV1 } from '../src/rfc64/legacy-swm-boundary-codec-v1.js';

const CG = 'hashed-in-one-order';
const AUTHOR = '0x1111111111111111111111111111111111111111';
const UAL = `did:dkg:otp:20430/${AUTHOR}/7`;

describe('what is hashed or read again later', () => {
  const under = <T>(language: string, work: () => T): T => {
    const system = useSystemLanguage(language);
    try { return work(); } finally { system.end(); }
  };

  it('has the same text on every node', () => {
    const routes = () => computeSwmSenderKeyRecipientRouteHash({
      contextGraphId: CG, recipients: ['peer-aa', 'peer-b', 'peer-z'].map((peerId) => ({ agentAddress: AUTHOR, recipientKeyId: 'key', peerId })),
    });
    const claims: CclFactTuple[] = ['aa', 'b', 'z'].map((who) => ['claim', who]);
    const facts = () => [hashCclFacts(claims), buildManualCclFacts(claims).factSetHash];
    for (const work of [routes, facts]) expect(under('da-DK', work)).toEqual(under('en-US', work));
  });

  it('is read whether this version or an earlier one wrote it', () => {
    const entries = ['aa', 'b', 'z'].map((name) => ({ contextGraphId: `${AUTHOR}/${name}`, kaUal: UAL }));
    const danish = [...entries].sort((a, b) => a.contextGraphId.localeCompare(b.contextGraphId, 'da-DK'));
    expect(danish).not.toEqual(entries);
    const file = (sorted: typeof entries) => encodeRfc64LegacySwmBoundaryCaptureV1({ version: 1, entries: sorted } as never);
    expect(under('da-DK', () => [...danish].sort(compareEntries as never))).toEqual(entries);
    for (const language of ['da-DK', 'en-US']) {
      expect(under(language, () => parseRfc64LegacySwmBoundaryCaptureV1(file(entries))).entries).toEqual(entries);
    }
    expect(under('da-DK', () => parseRfc64LegacySwmBoundaryCaptureV1(file(danish))).entries).toEqual(danish);
    for (const wrong of [[entries[1]!, entries[0]!, entries[2]!], [entries[0]!, entries[0]!]]) {
      expect(() => under('da-DK', () => parseRfc64LegacySwmBoundaryCaptureV1(file(wrong)))).toThrow(/duplicate or non-canonical/);
    }
  });
});
