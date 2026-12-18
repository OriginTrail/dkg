import { parseExactPullSource } from '@origintrail-official/dkg-publisher';
import type { Command } from 'commander';
import { ApiClient, type KnowledgeAssetCreateOptions } from '../api-client.js';
import type { ActionOpts } from '../cli-helpers.js';
import { requiredContextGraphId, subGraphName, inputFilePath, hasQuadInput, loadWritableInput, parseFinalizeAuthorOptions, addContextGraphOption, addSubGraphOption, addQuadInputOptions, addFinalizeAuthorOptions } from './knowledge-asset-options.js';
import { printJsonOrObject, printPendingCatalogHandoff, assertOneShotShareComplete } from './knowledge-asset-render.js';
import { runAction } from './knowledge-asset-action.js';

export function registerKnowledgeAssetDraftCommands(kaCmd: Command): void {
  addFinalizeAuthorOptions(addSubGraphOption(addQuadInputOptions(addContextGraphOption(
    kaCmd
      .command('create <name>')
      .description('Create a Knowledge Asset WM draft, optionally write/finalize/share in one call')
      .option('--json', 'Print the creation result as JSON')
      .option('--no-finalize', 'Leave the WM draft editable when writing payload quads')
      .option('--share', 'After writing and finalizing payload quads, share the KA from WM to SWM')
      .option('--await-curator-ack', 'Require curator acknowledgement when --share is used'),
  ))))
    .action(async (name: string, opts: ActionOpts) => runAction(async () => {
      const contextGraphId = requiredContextGraphId(opts);
      const input = hasQuadInput(opts) ? await loadWritableInput(opts) : undefined;
      const quads = input?.quads;
      if (opts.finalize !== false && input?.sourceKind === 'jsonld' && quads?.some((quad) => quad.graph !== '')) {
        throw new Error(
          'JSON-LD named graphs cannot be finalized yet. Use ka create --no-finalize to keep them in Working Memory, '
          + 'or rewrite the document into the default graph before finalizing or sharing.',
        );
      }
      if (opts.share === true && (!quads || quads.length === 0 || opts.finalize === false)) {
        throw new Error('--share requires non-empty payload quads and finalize enabled');
      }
      const authorOptions = parseFinalizeAuthorOptions(opts);
      const client = await ApiClient.connect();
      const createOptions: KnowledgeAssetCreateOptions = {
        ...(subGraphName(opts) ? { subGraphName: subGraphName(opts) } : {}),
        ...(quads ? { quads } : {}),
        ...(opts.finalize === false ? { finalize: false } : {}),
        ...authorOptions,
        ...(opts.share === true ? { alsoShareSwm: true } : {}),
        ...(opts.awaitCuratorAck === true ? { awaitCuratorAck: true } : {}),
      };
      // Fatal CLI handling exits immediately. Drain the whole recovery
      // record before either the partial-result or HTTP-error path throws.
      const output = (value: unknown) => new Promise<void>((resolve, reject) => {
        process.stdout.write(JSON.stringify(value) + '\n', error => error ? reject(error) : resolve());
      });
      const result = await client.createKnowledgeAsset(contextGraphId, name, createOptions).catch(async (error: unknown) => {
        const body = error && typeof error === 'object' && 'responseBody' in error ? error.responseBody : undefined;
        if (opts.json && body && typeof body === 'object' && 'created' in body && body.created === true) {
          await output(body);
        }
        throw error;
      });
      // Preserve the committed seal on a partial create even when sharing failed.
      if (opts.json) await output(result);
      if (opts.share === true) assertOneShotShareComplete(result, name, contextGraphId);
      if (opts.json) return;
      console.log('Knowledge asset create complete:');
      console.log(`  Name:           ${name}`);
      console.log(`  Context graph:  ${contextGraphId}`);
      if (quads) console.log(`  Written:        ${quads.length}`);
      if (result.status) console.log(`  Status:         ${result.status}`);
      if (result.assertionUri) console.log(`  Assertion URI:  ${result.assertionUri}`);
      if (result.merkleRoot) console.log(`  Merkle root:    ${result.merkleRoot}`);
      if (result.shareOperationId) console.log(`  Share op:       ${result.shareOperationId}`);
      printPendingCatalogHandoff(result);
      if (opts.share === true && result.promotedCount === 0) {
        console.log('  Note:           No new triples promoted; the KA may already be shared.');
      }
    }));

  addSubGraphOption(addQuadInputOptions(addContextGraphOption(
    kaCmd
      .command('write <name>')
      .description('Write RDF payload quads into a Knowledge Asset WM draft'),
  )))
    .action(async (name: string, opts: ActionOpts) => runAction(async () => {
      const contextGraphId = requiredContextGraphId(opts);
      const { quads } = await loadWritableInput(opts);
      const client = await ApiClient.connect();
      const subGraph = subGraphName(opts);
      const result = await client.knowledgeAssetWrite(contextGraphId, name, quads, subGraph ? { subGraphName: subGraph } : {});
      console.log('Knowledge asset write complete:');
      console.log(`  Name:           ${name}`);
      console.log(`  Context graph:  ${contextGraphId}`);
      console.log(`  Written:        ${result.written ?? quads.length}`);
    }));

  addSubGraphOption(addContextGraphOption(
    kaCmd
      .command('import-file <name>')
      .description('Import a local document into a Knowledge Asset WM draft via extraction')
      .option('-f, --input-file <path>', 'Path to the source document')
      .option('--file <path>', 'Deprecated alias for --input-file')
      .option('--content-type <type>', 'Override detected upload content type')
      .option('--ontology-ref <uri>', 'Context graph _ontology URI for guided extraction'),
  ))
    .action(async (name: string, opts: ActionOpts) => runAction(async () => {
      const contextGraphId = requiredContextGraphId(opts);
      const filePath = inputFilePath(opts);
      if (!filePath) throw new Error('Missing required option: --input-file <path>');
      const client = await ApiClient.connect();
      const result = await client.importAssertionFile(name, {
        filePath,
        contextGraphId,
        contentType: opts.contentType,
        ontologyRef: opts.ontologyRef,
        subGraphName: subGraphName(opts),
      });
      console.log('Knowledge asset import complete:');
      console.log(`  Name:                  ${name}`);
      console.log(`  Assertion URI:         ${result.assertionUri}`);
      console.log(`  File hash:             ${result.fileHash}`);
      if (result.detectedContentType) console.log(`  Detected content type: ${result.detectedContentType}`);
      if (result.extraction?.status) console.log(`  Extraction status:     ${result.extraction.status}`);
      if (typeof result.extraction?.tripleCount === 'number') console.log(`  Triples:               ${result.extraction.tripleCount}`);
    }));

  addSubGraphOption(addContextGraphOption(
    kaCmd
      .command('extraction-status <name>')
      .description('Show latest extraction status for an imported Knowledge Asset document'),
  ))
    .action(async (name: string, opts: ActionOpts) => runAction(async () => {
      const client = await ApiClient.connect();
      const result = await client.assertionExtractionStatus(name, requiredContextGraphId(opts), subGraphName(opts));
      console.log(`Extraction status for "${name}":`);
      if (result.assertionUri) console.log(`  Assertion URI:  ${result.assertionUri}`);
      if (result.fileHash) console.log(`  File hash:      ${result.fileHash}`);
      console.log(`  Status:         ${result.status ?? 'unknown'}`);
      if (result.pipelineUsed) console.log(`  Pipeline:       ${result.pipelineUsed}`);
      if (typeof result.tripleCount === 'number') console.log(`  Triples:        ${result.tripleCount}`);
      if (result.mdIntermediateHash) console.log(`  Markdown hash:  ${result.mdIntermediateHash}`);
      if (result.error) console.log(`  Error:          ${result.error}`);
    }));

  addFinalizeAuthorOptions(addSubGraphOption(addContextGraphOption(
    kaCmd
      .command('finalize <name>')
      .description('Finalize/seal a Knowledge Asset from WM')
      .option('--layer <layer>', 'Deprecated compatibility option: wm (swm is read-only)'),
  )))
    .action(async (name: string, opts: ActionOpts) => runAction(async () => {
      const authorOptions = parseFinalizeAuthorOptions(opts);
      const layer = opts.layer === undefined ? undefined : String(opts.layer);
      if (layer !== undefined && layer !== 'wm' && layer !== 'swm') {
        throw new Error('--layer must be wm or swm');
      }
      const client = await ApiClient.connect();
      const result = await client.knowledgeAssetFinalize(requiredContextGraphId(opts), name, {
        ...(subGraphName(opts) ? { subGraphName: subGraphName(opts) } : {}),
        ...(layer ? { layer } : {}),
        ...authorOptions,
      });
      console.log('Knowledge asset finalized:');
      console.log(`  Name:         ${name}`);
      console.log(`  Merkle root:  ${result.merkleRoot}`);
      console.log(`  Digest:       ${result.eip712Digest}`);
    }));
}

export function registerKnowledgeAssetDraftRecoveryCommands(kaCmd: Command): void {
  addSubGraphOption(addContextGraphOption(
    kaCmd
      .command('pull-from <name>')
      .description('Seed a fresh WM draft from SWM or VM state')
      .requiredOption('--layer <layer>', 'Source layer: swm or vm')
      .option('--on-conflict <mode>', 'Draft conflict mode: reject or replace (default: reject)')
      .option('--recover-exact-ual <ual>', 'Verify the existing draft against this pinned KA; never writes')
      .option('--recover-exact-root <root>', 'Merkle root retained with the pinned source before the original pull')
      .option('--recover-exact-version <version>', 'Assertion version for exact recovery (requires --recover-exact-ual)')
      .option('--json', 'Print JSON'),
  ))
    .action(async (name: string, opts: ActionOpts) => runAction(async () => {
      const layer = String(opts.layer);
      if (layer !== 'swm' && layer !== 'vm') throw new Error('--layer must be swm or vm');
      const onConflict = opts.onConflict === undefined ? undefined : String(opts.onConflict);
      if (onConflict !== undefined && onConflict !== 'reject' && onConflict !== 'replace') {
        throw new Error('--on-conflict must be reject or replace');
      }
      let recoverExact;
      try {
        recoverExact = parseExactPullSource(opts.recoverExactUal !== undefined || opts.recoverExactVersion !== undefined || opts.recoverExactRoot !== undefined
          ? { kaUal: opts.recoverExactUal, assertionVersion: opts.recoverExactVersion, merkleRoot: opts.recoverExactRoot } : undefined, onConflict);
      } catch {
        throw new Error('Exact recovery requires --recover-exact-ual, --recover-exact-version and --recover-exact-root and reject conflict mode');
      }
      const client = await ApiClient.connect();
      const result = await client.knowledgeAssetPullFrom(requiredContextGraphId(opts), name, layer, {
        ...(recoverExact ? { recoverExact } : {}),
        ...(subGraphName(opts) ? { subGraphName: subGraphName(opts) } : {}),
        ...(onConflict ? { onConflict } : {}),
      });
      printJsonOrObject(result, opts);
    }));

  addSubGraphOption(addContextGraphOption(
    kaCmd
      .command('discard <name>')
      .description('Discard a Knowledge Asset WM draft')
      .option('--json', 'Print JSON'),
  ))
    .action(async (name: string, opts: ActionOpts) => runAction(async () => {
      const client = await ApiClient.connect();
      const subGraph = subGraphName(opts);
      const result = await client.knowledgeAssetDiscard(requiredContextGraphId(opts), name, subGraph ? { subGraphName: subGraph } : {});
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      console.log(`Knowledge asset draft discarded: ${result.discarded ? 'yes' : 'no'}`);
    }));
}
