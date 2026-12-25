// What sharing a list of Working Memory assets comes to: every asset is sent, and the outcome
// names what was shared, what the node is still completing, and what failed.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const promoteAssertion = vi.hoisted(() => vi.fn());
vi.mock('../src/ui/api.js', async (orig) => ({ ...(await orig<typeof import('../src/ui/api.js')>()), promoteAssertion }));

const { HttpError, OutcomeUnknownError } = await import('../src/ui/http.js');
const { refusedShareOutcome, shareAll } = await import('../src/ui/lib/shareOutcome.js');

const running = () => new HttpError(503, 'store is busy', { recoveryState: 'pending' });
const items = (...names: string[]) => names.map((name) => ({ name }));
/** Share assets that get these answers in turn: a count of shared triples, or an error. */
function share(...answers: Array<number | Error>) {
  for (const answer of answers) {
    if (typeof answer === 'number') promoteAssertion.mockResolvedValueOnce({ promotedCount: answer });
    else promoteAssertion.mockRejectedValueOnce(answer);
  }
  return shareAll('cg', items(...['a', 'b', 'c', 'd', 'e'].slice(0, answers.length)));
}

beforeEach(() => { promoteAssertion.mockReset(); });

describe('shareAll', () => {
  it('counts what was shared and what was there already', async () => {
    expect(await share(3, 0, 1)).toEqual({ tone: 'success', text: 'Shared 2 complete Knowledge Assets to Shared Memory (1 already shared or still committing).' });
    expect(await share(0)).toMatchObject({ tone: 'success', noop: true, text: expect.stringContaining('No Knowledge Assets were newly shared') });
  });

  it('is a note while the node completes the rest by itself', async () => {
    const outcome = await share(1, running(), running(), running(), running());
    expect(outcome.tone).toBe('pending');
    expect(outcome.text).toContain('Shared 1 complete Knowledge Asset to Shared Memory. Still being shared: b, c, d and 1 more. The node completes this by itself');
  });

  it('is a warning when a part failed or got no answer', async () => {
    expect(await share(new OutcomeUnknownError('no answer'), 1)).toEqual({
      tone: 'warning',
      text: 'Shared 1 complete Knowledge Asset to Shared Memory. No answer in time: a. The node may still complete this: refresh before you share again.',
    });
    expect(await share(running(), new Error('disk full'))).toMatchObject({ tone: 'warning', text: expect.stringMatching(/^Still being shared: a\..*Could not be shared: b\. disk full$/) });
  });

  it('is a failure with the first reason when all failed', async () => {
    expect(await share(new Error('disk full'), new Error('other'))).toEqual({
      tone: 'danger', text: 'Could not be shared: a, b. First reason: disk full',
    });
    expect(promoteAssertion).toHaveBeenCalledTimes(2);
  });
});

describe('refusedShareOutcome', () => {
  it('is a note for a share that goes on, else a failure with the reason', () => {
    expect(refusedShareOutcome('notes', running())).toMatchObject({ tone: 'pending', text: expect.stringContaining('notes is still being shared') });
    expect(refusedShareOutcome('notes', new HttpError(409, 'x', { code: 'ASSERTION_NOT_PERSISTED' }))).toMatchObject({ tone: 'danger', text: expect.stringContaining('Re-import') });
    expect(refusedShareOutcome('notes', new Error('disk full'))).toEqual({ tone: 'danger', text: 'disk full' });
    expect(refusedShareOutcome('notes', undefined)).toEqual({ tone: 'danger', text: 'Action failed' });
  });
});
