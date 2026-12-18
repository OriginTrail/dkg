import type { Command } from 'commander';
import { ApiClient } from '../api-client.js';
import type { ActionOpts } from '../cli-helpers.js';
import { addFinalizedPublishOptions, parseFinalizedPublishOptions } from './finalized-publish-command-options.js';
import { printAsyncJobFailure } from './async-job-failure.js';
import { requiredContextGraphId, subGraphName, addContextGraphOption, addSubGraphOption } from './knowledge-asset-options.js';
import { assertPublishComplete } from './knowledge-asset-render.js';
import { runAction } from './knowledge-asset-action.js';

function publishCommand(command: Command) {
  return addFinalizedPublishOptions(addSubGraphOption(addContextGraphOption(command
    .option('--selected-author-agent-address <address>', 'Select the resident seal by author address')
    .option('--json', 'Print JSON'),
  )));
}

function publishRequest(opts: ActionOpts) {
  const scope = subGraphName(opts);
  return {
    ...(scope ? { subGraphName: scope } : {}),
    ...(opts.selectedAuthorAgentAddress === undefined ? {} : { selectedAuthorAgentAddress: String(opts.selectedAuthorAgentAddress) }),
    ...parseFinalizedPublishOptions(opts),
  };
}

export function registerKnowledgeAssetPublishCommands(kaCmd: Command): void {
  publishCommand(kaCmd.command('publish <name>')
    .description('Publish an already finalized and fully shared Knowledge Asset from SWM to VM')
    .option('--expected-author-digest <digest>', 'Require the EIP-712 digest returned by signed creation')
    .option('--expected-share-operation-id <id>', 'Require the original share operation with the signed digest'))
    .action(async (name: string, opts: ActionOpts) => runAction(async () => {
      const contextGraphId = requiredContextGraphId(opts);
      const { expectedAuthorDigest, expectedShareOperationId } = opts;
      if ((expectedAuthorDigest === undefined) !== (expectedShareOperationId === undefined)) {
        throw new Error('expectedAuthorDigest and expectedShareOperationId must be supplied together.');
      }
      const client = await ApiClient.connect();
      const base = publishRequest(opts);
      const result = await client.knowledgeAssetPublish(contextGraphId, name, expectedAuthorDigest === undefined
        ? base : { ...base, expectedAuthorDigest: String(expectedAuthorDigest), expectedShareOperationId: String(expectedShareOperationId) });
      assertPublishComplete(result, name, contextGraphId);
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      console.log('Knowledge asset VM publish complete:');
      console.log(`  Name:    ${name}`);
      if (result.kaId) console.log(`  KA ID:   ${result.kaId}`);
      if (result.ual) console.log(`  UAL:     ${result.ual}`);
      if (result.txHash) console.log(`  Tx hash: ${result.txHash}`);
      if (result.status) console.log(`  Status:  ${result.status}`);
    }));

  publishCommand(kaCmd.command('publish-async <name>')
    .description('Enqueue VM publish for an already finalized and fully shared Knowledge Asset'))
    .action(async (name: string, opts: ActionOpts) => runAction(async () => {
      const contextGraphId = requiredContextGraphId(opts);
      const client = await ApiClient.connect();
      const result = await client.knowledgeAssetPublishAsync(contextGraphId, name, publishRequest(opts));
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      console.log('Knowledge asset publish job accepted:');
      console.log(`  Job ID:     ${result.jobId}`);
      console.log(`  Context:    ${contextGraphId}`);
      console.log(`  Name:       ${name}`);
      console.log(`  Status:     ${result.status}`);
      if (result.shareOperationId) console.log(`  Share op:   ${result.shareOperationId}`);
      if (result.intentKey) console.log(`  Intent key: ${result.intentKey}`);
    }, (err) => printAsyncJobFailure(err, 'publish', opts)));
}
