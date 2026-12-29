import { afterEach, describe, expect, it } from 'vitest';
import { useSystemLanguage } from '../../../scripts/testing/system-language.js';
import { compareInOneLanguage } from '../src/index.js';

describe('compareInOneLanguage', () => {
  let system: ReturnType<typeof useSystemLanguage> | undefined;
  afterEach(() => { system?.end(); system = undefined; });
  const TEXTS = ['z', 'aa', 'č', 'c', 'B', 'b', '_', '1', 'é', 'dž', 'd', 'lj', 'l'];

  it('sorts like American English whatever language the system uses', () => {
    const expected = [...TEXTS].sort(new Intl.Collator('en-US').compare);
    for (const language of ['en-US', 'da-DK', 'hr-HR', 'cs-CZ', 'et-EE', 'lt-LT', 'sv-SE', 'tr-TR']) {
      system = useSystemLanguage(language);
      expect([...TEXTS].sort(compareInOneLanguage), language).toEqual(expected);
      system.end();
    }
    system = useSystemLanguage('da-DK');
    expect([...TEXTS].sort((a, b) => a.localeCompare(b))).not.toEqual(expected);
  });
});
