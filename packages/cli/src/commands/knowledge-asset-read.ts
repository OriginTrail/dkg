import type { Command } from 'commander';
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
}
