#!/usr/bin/env node
// The inventory check of scripts/devnet-test-private-inventory-growth.sh, on a
// node's inventory database, read-only. Run from the repository root after the
// agent package is built:
//
//   node scripts/devnet-private-inventory-check.mjs <inventory db> <context graph> <agent address> <shared asset>...
//
// Each shared asset is "<name> <share operation>", with "-" for a share that
// answered no operation. The context graph's paged inventory must belong to the
// node's agent, its stored head must pass the node's own head check and count
// exactly the shared assets, every stored row must be reachable from the signed
// root, and every shared asset must have its row under the share operation its
// share answered.
//
// Exit status: 0 when the inventory holds the shared assets (the summary goes to
// stdout), 1 otherwise (the reason goes to stderr).
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const MODULES = new URL('../packages/agent/dist/rfc64/inventory-v1/', import.meta.url);

/** "<name> <share operation>" lines, as the suite records its shares. */
export function parseSharedAssets(lines) {
  return lines.filter(Boolean).map(line => {
    const [name, operation, ...rest] = line.split(' ');
    if (!name || !operation || rest.length > 0) throw new Error(`not a shared asset and its share operation: ${line}`);
    return { name, operation };
  });
}

/**
 * Checks the paged inventory of `contextGraphId` in the database at `database`,
 * opened read-only. Resolves to the summary, or rejects with the first reason
 * the inventory does not hold `shared`.
 */
export async function checkPrivateInventory({ database, contextGraphId, agent, shared }) {
  const { decodeStoredPagedInventoryHead } = await import(new URL('paged-inventory-head.js', MODULES).href);
  const { PagedInventoryIndex } = await import(new URL('paged-inventory.js', MODULES).href);
  const fields = row => JSON.stringify(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : 1)));
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const heads = db.prepare('SELECT namespace, head_json FROM rfc64_swm_paged_heads').all()
      .filter(record => JSON.parse(record.head_json).payload?.scope?.contextGraphId === contextGraphId);
    if (heads.length !== 1) throw new Error(`${heads.length} paged inventories name the context graph, expected one`);
    const [{ namespace, head_json: text }] = heads;
    const author = JSON.parse(text).payload.scope.authorAddress;
    if (author !== agent.toLowerCase()) throw new Error(`the paged inventory belongs to ${author}, not to the node agent`);
    // The check the node runs on every read of a stored head: its scope digest, its author and signature.
    const head = decodeStoredPagedInventoryHead(text, { namespace, issuer: author });
    const root = head.payload.root;
    if ((root?.count ?? 0) !== shared.length) throw new Error(`the signed head counts ${root?.count ?? 0} rows, expected ${shared.length}`);
    const index = new PagedInventoryIndex(db, namespace);
    const rows = new Map();
    for (const { body } of db.prepare('SELECT body FROM rfc64_swm_paged_nodes WHERE namespace = ? AND length(id) = 64').all(namespace)) {
      const [stored] = JSON.parse(Buffer.from(body).toString('utf8'));
      const row = index.get(root, stored.kaUal);
      if (!row || fields(row) !== fields(stored)) throw new Error(`the stored row of ${stored.assertionCoordinate} is not in the signed inventory`);
      rows.set(row.assertionCoordinate, row);
    }
    if (rows.size !== shared.length) throw new Error(`${rows.size} stored rows are in the signed inventory, expected ${shared.length}`);
    for (const { name, operation } of shared) {
      const row = rows.get(name);
      if (!row) throw new Error(`the signed inventory has no row for ${name}`);
      if (operation !== '-' && row.shareOperationId !== operation) {
        throw new Error(`${name}: its row names share operation ${row.shareOperationId}, its share answered ${operation}`);
      }
    }
    const named = shared.filter(({ operation }) => operation !== '-').length;
    return `the signed inventory holds all ${rows.size} shared assets, ${named} matched by share operation (head version ${head.payload.version})`;
  } finally {
    db.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [database, contextGraphId, agent, ...lines] = process.argv.slice(2);
  try {
    if (!database || !contextGraphId || !agent) {
      throw new Error('usage: devnet-private-inventory-check.mjs <inventory db> <context graph> <agent address> <shared asset>...');
    }
    console.log(await checkPrivateInventory({ database, contextGraphId, agent, shared: parseSharedAssets(lines) }));
  } catch (error) {
    console.error(`[private-inventory] ${error.message}`);
    process.exitCode = 1;
  }
}
