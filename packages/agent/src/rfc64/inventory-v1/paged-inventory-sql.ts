/** Private local authenticated pages only. Each live branch has 2–16 children.
 * Leaf keys retain the same uniqueness rules as the normalized V1 inventory.
 */
export const PAGED_INVENTORY_OBJECT_SQL: Readonly<Record<string, string>> = Object.freeze({
  rfc64_swm_paged_nodes: `CREATE TABLE rfc64_swm_paged_nodes (
    namespace TEXT NOT NULL,
    id TEXT NOT NULL CHECK(length(id) <= 64),
    body BLOB NOT NULL CHECK(length(body) > 0 AND length(body) <= 16384),
    assertion_coordinate TEXT,
    share_operation_id TEXT,
    CHECK ((length(id) = 64 AND assertion_coordinate IS NOT NULL AND share_operation_id IS NOT NULL)
      OR (length(id) < 64 AND assertion_coordinate IS NULL AND share_operation_id IS NULL)),
    PRIMARY KEY(namespace, id),
    UNIQUE(namespace, assertion_coordinate),
    UNIQUE(namespace, share_operation_id)
  ) STRICT, WITHOUT ROWID`,
});
