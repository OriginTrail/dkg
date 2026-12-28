import type { Command } from 'commander';
import type { PrivateContentOpenToAllPage } from '@origintrail-official/dkg-publisher';
import { ApiClient } from '../api-client.js';
import { formatQuadObject, type ActionOpts } from '../cli-helpers.js';
import { requiredContextGraphId, subGraphName, addContextGraphOption, addSubGraphOption } from './knowledge-asset-options.js';
import { printJsonOrObject } from './knowledge-asset-render.js';
import { runAction } from './knowledge-asset-action.js';

export function registerKnowledgeAssetReadCommands(kaCmd: Command): void {
  addSubGraphOption(addContextGraphOption(
    kaCmd
      .command('query <name>')
      .description('Inspect WM quads for a Knowledge Asset')
      .option('--json', 'Print JSON instead of N-Quads-like lines'),
  ))
    .action(async (name: string, opts: ActionOpts) => runAction(async () => {
      const client = await ApiClient.connect();
      const result = await client.queryAssertion(name, {
        contextGraphId: requiredContextGraphId(opts),
        subGraphName: subGraphName(opts),
      });
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      if (result.count === 0) {
        console.log(`No quads found for Knowledge Asset "${name}".`);
        return;
      }
      for (const quad of result.quads) {
        console.log(`<${quad.subject}> <${quad.predicate}> ${formatQuadObject(quad.object)} <${quad.graph}> .`);
      }
      console.log(`\n${result.count} quad(s)`);
    }));

  addSubGraphOption(addContextGraphOption(
    kaCmd
      .command('history <name>')
      .alias('status')
      .description('Show Knowledge Asset lifecycle state/history descriptor')
      .option('--agent-address <address>', 'Read descriptor for a specific agent address')
      .option('--json', 'Print JSON'),
  ))
    .action(async (name: string, opts: ActionOpts) => runAction(async () => {
      const client = await ApiClient.connect();
      const result = await client.getKnowledgeAsset(
        requiredContextGraphId(opts),
        name,
        subGraphName(opts),
        opts.agentAddress ? String(opts.agentAddress) : undefined,
      );
      printJsonOrObject(result, opts);
    }));

  kaCmd
    .command('list-open-private')
    .description('List the Knowledge Assets on this node whose private part every node may read')
    .option('--json', 'Print JSON')
    .action(async (opts: ActionOpts) => runAction(async () => {
      const { assets, unchecked } = await readOpenPrivateContent(await ApiClient.connect());
      if (opts.json) {
        console.log(JSON.stringify({ assets, unchecked }, null, 2));
      } else {
        for (const asset of assets) {
          console.log([
            asset.ual,
            asset.assertionVersion === undefined ? asset.state : `${asset.state} version ${asset.assertionVersion}`,
            asset.subGraphName === undefined ? asset.contextGraphId : `${asset.contextGraphId}/${asset.subGraphName}`,
            asset.name ?? '-',
            `${asset.privateTripleCount ?? 'unknown number of'} private triple(s)`,
          ].join('\t'));
        }
        console.log(`${assets.length} Knowledge Asset(s) with a private part that every node may read.`);
        for (const { ual, reason } of unchecked) console.error(`Could not check ${ual}: ${reason}`);
      }
      // A script must be able to tell a complete list from one with gaps.
      if (unchecked.length > 0) process.exitCode = 1;
    }));
}

async function readOpenPrivateContent(client: ApiClient): Promise<Omit<PrivateContentOpenToAllPage, 'nextCursor'>> {
  const pages: PrivateContentOpenToAllPage[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.openPrivateContent(cursor);
    pages.push(page);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return { assets: pages.flatMap((page) => page.assets), unchecked: pages.flatMap((page) => page.unchecked) };
}
