import { describe, expect, it } from 'vitest';
import { asAbortError } from '../src/abort-error.js';

describe('the reason of a cancelled signal as an error', () => {
  it('passes an AbortError on as it is', () => {
    const reason = Object.assign(new Error('stop'), { name: 'AbortError' });
    expect(asAbortError(reason)).toBe(reason);
  });

  it.each([
    ['another error', new Error('too late'), 'too late'],
    ['an error without a message', new Error(''), 'aborted'],
    ['a text', 'the peer has gone', 'the peer has gone'],
    ['anything else', { code: 7 }, 'aborted'],
  ])('makes an AbortError of %s', (_name, reason, message) => {
    const error = asAbortError(reason) as Error & { cause?: unknown };
    expect(error).toMatchObject({ name: 'AbortError', message });
    expect(error.cause).toBe(reason instanceof Error ? reason : undefined);
  });
});
