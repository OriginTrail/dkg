/**
 * One node of the tests of shares and languages, here and in the agent, started under a `LANG` of its
 * own: the language is the real one of the process. Prints one line of JSON.
 *
 *   share <folder>          shares, and keeps the file of the share in <folder>
 *   serve <folder>          the same, with the records that this node serves to others
 *   read <folder> <digest>  whether this node takes the file that <digest> names for these rows
 *   earlier <folder>        has a share from before the update, and publishes it from the queue
 */
import { resolveKnowledgeAssetWorkspaceHead, resolveKnowledgeAssetWorkspaceHeadPublicQuads } from '../../src/workspace-resolution.js';
import { CONTEXT_GRAPH_ID, ROWS, UAL, asStoredEarlier, nodeWithShare } from './earlier-share.js';

const [command, folder, digest] = process.argv.slice(2);
const node = await nodeWithShare(folder!);
const language = new Intl.Collator().resolvedOptions().locale;
let report: Record<string, unknown> = {};
if (command === 'read') {
  report = { valid: await node.publicSnapshotStore.validateSnapshot(digest!, digest!, ROWS.length) };
} else {
  report.digest = (await node.publisher.stageKnowledgeAssetSharedWorkingMemoryV1(node.share)).publicQuadsDigest;
}
if (command === 'earlier') {
  report.digest = await asStoredEarlier(node, language);
  const scope = { store: node.store, graphManager: node.graphManager, contextGraphId: CONTEXT_GRAPH_ID, publicSnapshotStore: node.publicSnapshotStore };
  const head = await resolveKnowledgeAssetWorkspaceHead({ ...scope, kaUal: UAL });
  report.read = (await resolveKnowledgeAssetWorkspaceHeadPublicQuads({ ...scope, head: head! })).quads.length;
  report.queued = (await node.publisher.stageKnowledgeAssetSharedWorkingMemoryV1({ ...node.share, reuseExistingOperation: true })).publicQuadsDigest;
}
if (command === 'serve') {
  const rows = await node.store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${node.metaGraph}> { ?s ?p ?o } }`);
  if (rows.type !== 'bindings') throw new Error('no bindings');
  report.payload = ROWS;
  report.meta = rows.bindings.map(({ s, p, o }) => ({ subject: s, predicate: p, object: o, graph: node.metaGraph }));
}
process.stdout.write(`${JSON.stringify({ language, ...report })}\n`);
process.exit(0);
