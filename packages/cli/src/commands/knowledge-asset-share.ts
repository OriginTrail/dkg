import type { Command } from 'commander';
import { ApiClient } from '../api-client.js';
import type { ActionOpts } from '../cli-helpers.js';
import { parseOptionalPositiveInteger } from '../cli-option-parsers.js';
import { parseJobListPagingOptions, readJobList } from '../job-list-paging.js';
import { printAsyncJobFailure, printClearJobFailure, printShareFailure } from './async-job-failure.js';
import { requiredContextGraphId, subGraphName, parseShareJobStates, SHARE_JOB_STATES, addContextGraphOption, addSubGraphOption } from './knowledge-asset-options.js';
import { printJsonOrObject, printPendingCatalogHandoff, assertSharePromotedContent } from './knowledge-asset-render.js';
import { runAction, publishNextCommand, shareCommand } from './knowledge-asset-action.js';

export function registerKnowledgeAssetShareCommands(kaCmd: Command): void {
  addSubGraphOption(addContextGraphOption(
    kaCmd
      .command('share <name>')
      .description('Share a finalized Knowledge Asset from WM to SWM')
      .option('--await-curator-ack', 'Require curator acknowledgement'),
  ))
    .action(async (name: string, opts: ActionOpts) => runAction(async () => {
      const contextGraphId = requiredContextGraphId(opts);
      const client = await ApiClient.connect();
      const result = await client.knowledgeAssetShare(contextGraphId, name, {
        ...(subGraphName(opts) ? { subGraphName: subGraphName(opts) } : {}),
        ...(opts.awaitCuratorAck === true ? { awaitCuratorAck: true } : {}),
      });
      assertSharePromotedContent(result, name, contextGraphId);
      console.log('Knowledge asset shared to SWM:');
      console.log(`  Name:           ${name}`);
      console.log(`  Context graph:  ${contextGraphId}`);
      console.log(`  Triples:        ${result.promotedCount}`);
      if (result.promotedCount === 0) console.log('  Note:           No new triples promoted; the KA may already be shared.');
      if (result.sealed !== undefined) console.log(`  Sealed:         ${result.sealed}`);
      if (result.publishReady !== undefined) console.log(`  Publish ready:  ${result.publishReady}`);
      if (result.shareOperationId) console.log(`  Share op:       ${result.shareOperationId}`);
      printPendingCatalogHandoff(result);
      if (result.publishReady === true) console.log(`  Next:           ${publishNextCommand(name, contextGraphId, opts)}`);
    }, (err) => printShareFailure(err, name, () => shareCommand(name, requiredContextGraphId(opts), opts))));

  addSubGraphOption(addContextGraphOption(
    kaCmd
      .command('share-async <name>')
      .description('Enqueue an async WM-to-SWM share job for a Knowledge Asset'),
  ))
    .action(async (name: string, opts: ActionOpts) => runAction(async () => {
      const client = await ApiClient.connect();
      const subGraph = subGraphName(opts);
      const result = await client.knowledgeAssetShareAsync(requiredContextGraphId(opts), name, subGraph ? { subGraphName: subGraph } : {});
      console.log('Knowledge asset share job accepted:');
      console.log(`  Job ID:  ${result.jobId}`);
      console.log(`  State:   ${result.state}`);
    }, (err) => printAsyncJobFailure(err, 'share')));

  addContextGraphOption(
    kaCmd
      .command('share-jobs')
      .description('List async SWM share jobs')
      .option('--state <state>', `Comma-separated state filter (${SHARE_JOB_STATES.join('|')})`)
      .option('--limit <n>', 'Maximum jobs to return (1-1000)')
      .option('--cursor <cursor>', 'Print one page, the one after this cursor (the "Next cursor" of an earlier page)')
      .option('--page-size <n>', 'Print one page of this many jobs (1-1000, 100 by default); with --all, jobs per request')
      .option('--all', 'Page through to the end and print every job, in enqueue order')
      .option('--json', 'Print JSON'),
  )
    .action(async (opts: ActionOpts) => runAction(async () => {
      const paging = parseJobListPagingOptions(opts);
      const limit = parseOptionalPositiveInteger(opts.limit, '--limit');
      const states = parseShareJobStates(opts.state);
      const client = await ApiClient.connect();
      const filter = {
        ...(opts.contextGraphId || opts.contextGraph ? { contextGraphId: requiredContextGraphId(opts) } : {}),
        ...(states ? { state: states } : {}),
      };
      const result = await readJobList(
        paging,
        () => client.knowledgeAssetShareJobs({ ...filter, ...(limit !== undefined ? { limit } : {}) }),
        (cursor, pageSize) => client.knowledgeAssetShareJobs({ ...filter, cursor, pageSize }),
      );
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      // A single page (the only answer with `complete`) can be empty while more follow, so it prints its footer instead.
      if (result.jobs.length === 0 && result.complete === undefined) {
        console.log('No Knowledge Asset share jobs found.');
        return;
      }
      for (const job of result.jobs) {
        console.log(`${job.jobId}\t${job.state}\t${job.contextGraphId}\t${job.assertionName}`);
      }
      if (result.complete !== undefined) {
        console.log(result.nextCursor ? `Next cursor: ${result.nextCursor}` : 'No further jobs when this page was read.');
      }
    }));

  kaCmd
    .command('share-job <job-id>')
    .description('Show async SWM share job details')
    .option('--json', 'Print JSON')
    .action(async (jobId: string, opts: ActionOpts) => runAction(async () => {
      const client = await ApiClient.connect();
      const result = await client.knowledgeAssetShareJob(jobId);
      printJsonOrObject(result, opts);
    }));

  kaCmd
    .command('cancel-share-job <job-id>')
    .description('Cancel a queued async SWM share job')
    .action(async (jobId: string) => runAction(async () => {
      const client = await ApiClient.connect();
      const result = await client.knowledgeAssetCancelShareJob(jobId);
      console.log(`Cancelled share job ${result.jobId}; state=${result.state}`);
    }));

  kaCmd
    .command('clear-share-job <job-id>')
    .description('Remove one finished SWM share job through the running daemon')
    .action(async (jobId: string) => runAction(async () => {
      const client = await ApiClient.connect();
      const result = await client.knowledgeAssetClearShareJob(jobId);
      console.log(`Share job ${result.jobId}: ${result.outcome}`);
    }, printClearJobFailure));

  kaCmd
    .command('recover-share-job <job-id>')
    .description('Recover a failed async SWM share job')
    .action(async (jobId: string) => runAction(async () => {
      const client = await ApiClient.connect();
      const result = await client.knowledgeAssetRecoverShareJob(jobId);
      console.log(`Recovered share job ${result.jobId}; state=${result.state}`);
    }));
}
