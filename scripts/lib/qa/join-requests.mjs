// Which join requests reached a curator's node, from that node's own log.
//
// GET /api/context-graph/{id}/join-requests lists only requests that wait for a
// decision. The request of an agent that is already on the member list is
// approved at once and never shows there, so an empty list doesn't tell whether
// such an agent asked. The node logs every request it gets, before it decides.

/**
 * The join requests for one context graph that a log names, in their order:
 * `from`, the end of the asking node's peer ID; `agentAddress`, or null when the
 * node turned the request away before it looked at the agent.
 */
export function joinRequestsIn(log, contextGraphId) {
  const marker = ` for "${contextGraphId}": `;
  return log.split('\n').flatMap(line => {
    const from = /\bPROTOCOL_JOIN_REQUEST from (\S+) for "/.exec(line)?.[1];
    if (!from || !line.includes(`${from}${marker}`)) return [];
    const said = line.slice(line.indexOf(marker) + marker.length);
    return [{ from, agentAddress: /^accepted for admission processing for (0x[0-9a-fA-F]{40})\b/.exec(said)?.[1] ?? null }];
  });
}
