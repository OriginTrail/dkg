import { describe, expect, it } from 'vitest';
import { useSystemLanguage } from '../../../scripts/testing/system-language.js';
import { buildRfc64CatalogConfigurationEvidenceV1 } from '../src/daemon/routes/rfc64-status-block.js';

describe('the digest of the catalog configuration', () => {
  it('is the same for one configuration whatever language the system uses', () => {
    const owner = '0x1111111111111111111111111111111111111111';
    const digest = (language: string) => {
      const system = useSystemLanguage(language);
      try {
        return buildRfc64CatalogConfigurationEvidenceV1({
          configuration: { source: 'omitted' },
          execution: {
            mode: 'active',
            rollout: { killSwitch: false, defaultMode: 'catalog', contextGraphModes: { [`${owner}/aa`]: 'legacy', [`${owner}/b`]: 'shadow' } },
          },
        } as never).digest;
      } finally { system.end(); }
    };
    expect(digest('da-DK')).toBe(digest('en-US'));
  });
});
