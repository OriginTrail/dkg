import type { Command } from 'commander';
import { registerKnowledgeAssetDraftCommands, registerKnowledgeAssetDraftRecoveryCommands } from './knowledge-asset-draft.js';
import { registerKnowledgeAssetShareCommands } from './knowledge-asset-share.js';
import { registerKnowledgeAssetPublishCommands } from './knowledge-asset-publish.js';
import { registerKnowledgeAssetReadCommands } from './knowledge-asset-read.js';

export function registerKnowledgeAssetCommand(program: Command): void {
  const kaCmd = program
    .command('knowledge-asset')
    .alias('ka')
    .description('Knowledge Asset lifecycle commands');

  registerKnowledgeAssetDraftCommands(kaCmd);
  registerKnowledgeAssetShareCommands(kaCmd);
  registerKnowledgeAssetPublishCommands(kaCmd);
  registerKnowledgeAssetDraftRecoveryCommands(kaCmd);
  registerKnowledgeAssetReadCommands(kaCmd);
}
