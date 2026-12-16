import { describe, expect, it } from 'vitest';
import { publisherAdmissionOptions } from '../src/publisher-admission.js';

describe('publisher admission snapshot', () => {
  it('leaves the publisher default in effect when absent', () => {
    expect(publisherAdmissionOptions()).toStrictEqual({ maxRetries: undefined });
  });

  it.each([0, 4])('keeps only the admission fields for %i retries', maxRetries => {
    const config = { maxRetries, enabled: true, autoRetryEnabled: false };
    const options = publisherAdmissionOptions(config);
    config.maxRetries++;
    expect(options).toStrictEqual({ maxRetries });
    expect(Object.isFrozen(options)).toBe(true);
  });
});
