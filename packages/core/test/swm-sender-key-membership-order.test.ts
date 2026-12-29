import { describe, expect, it } from 'vitest';
import { useSystemLanguage } from '../../../scripts/testing/system-language.js';
import { computeSwmSenderKeyMembershipHash } from '../src/index.js';

describe('the membership hash of a Sender Key', () => {
  it('is the same under every system language, as the next start of the node compares it', () => {
    const members = [`0x${'aa'.repeat(20)}`, `0x${'b1'.repeat(20)}`].flatMap((agentAddress) =>
      ['key-aa', 'key-b'].map((recipientKeyId) => ({ agentAddress, recipientKeyId })));
    const hash = (language: string) => {
      const system = useSystemLanguage(language);
      try { return computeSwmSenderKeyMembershipHash({ contextGraphId: 'members', members }); } finally { system.end(); }
    };
    expect(hash('da-DK')).toBe(hash('en-US'));
  });
});
