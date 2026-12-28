// What scripts/devnet-test-sharing-settings.mjs reads out of a node's files and
// answers. Nothing here talks to a node.

/** The text of a literal, from a query's cell or from a serialized term such as "a\nb"^^<type>. */
export function textOf(cell) {
  const term = String(cell !== null && typeof cell === 'object' ? cell.value ?? '' : cell ?? '');
  const end = term.lastIndexOf('"');
  return term.startsWith('"') && end > 0 ? JSON.parse(term.slice(0, end + 1)) : term;
}

/**
 * What a store's N-Quads file holds about a subject in shared memory: the
 * objects as they are written there. Drafts, metadata and published copies lie
 * in graphs of other names and are left out.
 */
export function sharedCopies(nquads, subject) {
  const start = `<${subject}> `, copies = [];
  for (const line of nquads.split('\n')) {
    if (!line.startsWith(start)) continue;
    const [, predicate, object, graph] = /^<[^>]*> <([^>]*)> (.*) <([^<>]*)> \.\s*$/.exec(line) ?? [];
    if (graph?.endsWith('/_shared_memory') || graph?.includes('/_shared_memory/')) copies.push({ predicate, object, graph });
  }
  return copies;
}

/** Over what a node is connected to a peer: for each open connection the peer ID of the relay, or 'direct'. */
export function waysTo(connections, peerId) {
  return connections.filter(connection => connection.peerId === peerId).map(({ remoteAddr }) =>
    (remoteAddr.includes('/p2p-circuit') ? /\/p2p\/([^/]+)\/p2p-circuit/.exec(remoteAddr)?.[1] ?? remoteAddr : 'direct'));
}

/** A config with some of its members as they were before; everything else stays as it is now. */
export function membersBack(config, before, members) {
  const back = { ...config };
  for (const member of members) {
    if (Object.hasOwn(before, member)) back[member] = before[member];
    else delete back[member];
  }
  return back;
}
