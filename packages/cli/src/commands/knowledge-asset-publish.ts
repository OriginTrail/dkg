import type { Command } from 'commander';
import { ApiClient } from '../api-client.js';
import type { ActionOpts } from '../cli-helpers.js';
import { addFinalizedPublishOptions, parseFinalizedPublishOptions } from './finalized-publish-command-options.js';
import { printAsyncJobFailure } from './async-job-failure.js';
import { requiredContextGraphId, subGraphName, addContextGraphOption, addSubGraphOption } from './knowledge-asset-options.js';
import { assertPublishComplete } from './knowledge-asset-render.js';
import { runAction } from './knowledge-asset-action.js';

export function registerKnowledgeAssetPublishCommands(kaCmd: Command): void {
  addFinalizedPublishOptions(addSubGraphOption(addContextGraphOption(
    kaCmd
      .command('publish <name>')
      .description('Publish an already finalized and fully shared Knowledge Asset from SWM to VM')
      .option('--json', 'Print JSON'),
  )))
    .action(async (name: string, opts: ActionOpts) => runAction(async () => {
      const contextGraphId = requiredContextGraphId(opts);
      const client = await ApiClient.connect();
      const result = await client.knowledgeAssetPublish(contextGraphId, name, {
        ...(subGraphName(opts) ? { subGraphName: subGraphName(opts) } : {}),
        ...parseFinalizedPublishOptions(opts),
      });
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
      const facts = !result.catalogObligationPending && result.publishAttribution;
      if (facts) {
        console.log(`  Signer ${facts.signerWallet} (node ${facts.signerNodeIdentityId ?? 'unknown'})`);
        console.log(`  Publisher claim ${facts.publisherNodeIdentityId} · PCA ${facts.pcaAccountId} · primary node ${facts.pcaPrimaryNode ?? 'unknown'}`);
        console.log(`  Allocation node ${facts.allocationNode ?? facts.allocationStatus}`);
        if (facts.publisherDiffersFromPrimary) console.warn('  Warning: the publisher claim differs from the PCA primary node. Allocation follows the PCA schedule.');
      }
    }));

  addFinalizedPublishOptions(addSubGraphOption(addContextGraphOption(
    kaCmd
      .command('publish-async <name>')
      .description('Enqueue VM publish for an already finalized and fully shared Knowledge Asset')
      .option('--json', 'Print JSON'),
  )))
    .action(async (name: string, opts: ActionOpts) => runAction(async () => {
      const contextGraphId = requiredContextGraphId(opts);
      const client = await ApiClient.connect();
      const result = await client.knowledgeAssetPublishAsync(contextGraphId, name, {
        ...(subGraphName(opts) ? { subGraphName: subGraphName(opts) } : {}),
        ...parseFinalizedPublishOptions(opts),
      });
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
