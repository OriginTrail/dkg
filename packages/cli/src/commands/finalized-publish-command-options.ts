import { Command } from 'commander';
import { PUBLICATION_PRICING_POLICIES } from '@origintrail-official/dkg-publisher';
import {
  formatFinalizedPublishOptionError,
  type KnowledgeAssetFinalizedPublishOptions,
  type CliFinalizedPublishInput,
  parseCliFinalizedPublishOptions,
} from '../finalized-publish-options.js';

const CLI_ERROR_LABELS: Partial<Record<keyof KnowledgeAssetFinalizedPublishOptions, string>> = {
  publishEpochs: '--publish-epochs',
  pricingPolicy: '--pricing-policy',
  publisherNodeIdentityIdOverride: '--publisher-node-identity-id',
};

export function addFinalizedPublishOptions(command: Command): Command {
  return command
    .option('--publish-epochs <count>', 'Initial lifetime in epochs (default 12, or eligible PCA lock). An explicit lifetime must match the PCA lock exactly or the signer pays full TRAC.')
    .option('--pricing-policy <policy>', `Token pricing basis (supported: ${PUBLICATION_PRICING_POLICIES.join(', ')})`)
    .option('--publisher-node-identity-id <id>', 'Publisher node identity id override; use 0 for no-attribution');
}

export function parseFinalizedPublishOptions(opts: CliFinalizedPublishInput): KnowledgeAssetFinalizedPublishOptions {
  const parsed = parseCliFinalizedPublishOptions(opts);
  if (!parsed.ok) {
    throw new Error(formatFinalizedPublishOptionError(parsed.error, CLI_ERROR_LABELS, { quoteField: false }));
  }
  if (parsed.options.publishEpochs !== undefined) {
    console.warn(
      `Explicit publish lifetime of ${parsed.options.publishEpochs} epochs. PCA funding requires an exact lock match. A shorter or longer lifetime charges the signing wallet full TRAC.`,
    );
  }
  return parsed.options;
}
