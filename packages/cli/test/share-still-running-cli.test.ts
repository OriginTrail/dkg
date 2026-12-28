/**
 * The node can refuse a share with 503 and complete it by itself. `dkg ka create --share` and `dkg ka share` printed
 * only the error text then, as if nothing had been created or shared. They now say what is done, which job completes
 * the share, and what confirms it; for a create whose share is missing, the command that shares the asset. The exit code stays 1: a script must not go on to publish.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { ApiClient } from '../src/api-client.js';
import { registerKnowledgeAssetCommand } from '../src/commands/knowledge-asset.js';

type Answer = Record<string, unknown> & { error: string };
const { oneShotShare } = JSON.parse(readFileSync(new URL('../../../tests/fixtures/partial-outcomes.json', import.meta.url), 'utf-8')) as {
  oneShotShare: Array<{ case: string; running: boolean; httpStatus: number; answer: Answer }>;
};
const running = oneShotShare.find((outcome) => outcome.running)!;

describe('a share that the node completes by itself', () => {
  const err: string[] = [];
  let folder: string;
  let input: string;

  beforeEach(() => {
    err.length = 0;
    folder = mkdtempSync(join(tmpdir(), 'share-still-running-'));
    input = join(folder, 'notes.nt');
    writeFileSync(input, '<urn:s> <urn:p> "v" .\n');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { err.push(args.map(String).join(' ')); });
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`process.exit:${code}`); }) as never);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(folder, { recursive: true, force: true });
  });

  async function refused(method: 'createKnowledgeAsset' | 'knowledgeAssetShare', status: number, answer: Answer, args: string[]): Promise<string[]> {
    vi.spyOn(ApiClient, 'connect').mockResolvedValue({
      [method]: vi.fn().mockRejectedValue(ApiClient.httpError(status, answer.error, answer)),
    } as unknown as ApiClient);
    const root = new Command().name('dkg').exitOverride();
    registerKnowledgeAssetCommand(root);
    await expect(root.parseAsync(['ka', ...args], { from: 'user' })).rejects.toThrow('process.exit:1');
    return err;
  }

  it('ka create --share says that the asset is there and its share still running', async () => {
    const args = ['create', 'notes', '-c', 'team', '--input-file', input, '--share', '--sub-graph-name', 'drafts'];
    expect(await refused('createKnowledgeAsset', running.httpStatus, running.answer, args)).toEqual([
      `Created and sealed Knowledge Asset "notes". Its share to SWM is still running (${running.answer.error}); the node completes it by itself.`,
      '  Follow:  dkg ka share-job promote-7f3a',
      '  Next:    once that job has succeeded, dkg ka share notes --context-graph-id team --sub-graph-name drafts confirms the share; '
        + 'publish after that, and do not create the asset again',
    ]);
  });

  it('ka share says that the share is still running', async () => {
    const { created: _created, ...answer } = running.answer;
    expect(await refused('knowledgeAssetShare', 503, answer as Answer, ['share', 'notes', '-c', 'team'])).toEqual([
      `The share of Knowledge Asset "notes" to SWM is still running (${running.answer.error}); the node completes it by itself.`,
      '  Follow:  dkg ka share-job promote-7f3a',
      '  Next:    once that job has succeeded, dkg ka share notes --context-graph-id team confirms the share; publish after that',
    ]);
  });

  it.each(oneShotShare.filter((outcome) => !outcome.running))('ka create --share says that only the share is missing when $case', async ({ httpStatus, answer }) => {
    expect(await refused('createKnowledgeAsset', httpStatus, answer, ['create', 'notes', '-c', 'team', '--input-file', input, '--share'])).toEqual([
      `Created and sealed Knowledge Asset "notes", but the node could not confirm its share to SWM (${answer.error}).`,
      ...(answer.recoveryJobId ? [`  Follow:  dkg ka share-job ${String(answer.recoveryJobId)}`] : []),
      ...(answer.recoveryState === 'inspection-required'
        ? [`  Next:    remove the cause, then dkg ka recover-share-job ${String(answer.recoveryJobId)}; publish once that job has succeeded, `
            + 'and do not create the asset again',
          '  Note:    if recovery is refused, as after a partial promote, check what reached SWM before you share the content under another name']
        : ['  Next:    dkg ka share notes --context-graph-id team shares it; publish after that, and do not create the asset again']),
    ]);
  });

  it('keeps the error of a refusal that created nothing', async () => {
    expect(await refused('createKnowledgeAsset', 409, { error: 'The name is taken' }, ['create', 'notes', '-c', 'team', '--input-file', input, '--share']))
      .toEqual(['The name is taken']);
  });
});
