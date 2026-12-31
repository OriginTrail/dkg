// SPDX-License-Identifier: Apache-2.0
import { DKG_ONTOLOGY, escapeSparqlLiteral, sparqlIri } from '@origintrail-official/dkg-core';
import type { Quad, QueryOptions, TripleStore } from '@origintrail-official/dkg-storage';
import { withoutAgentProfileUpdates } from './agent-profile-updates.js';
import { isAgentRegistrationTime, planRegistrationWrites } from './agent-registration-time.js';
import { AGENT_REGISTRY_GRAPH } from './profile.js';

const PAGE = 1024;
const predicate = DKG_ONTOLOGY.PROV_AT_TIME;

/**
 * Retire old heartbeat times even for agents that never sync again. One
 * bounded page per maintenance tick. The cursor is only an optimization.
 * A restart scans again and an interrupted write is safe to repeat.
 */
export class RegistrationTimeCleanup {
  private after?: string;
  private finished = false;

  async step(store: TripleStore, now = Date.now()): Promise<number> {
    if (this.finished) return 0;
    return withoutAgentProfileUpdates(store, async () => {
      if (this.finished) return 0;
      const options: QueryOptions = { priority: 'background', source: 'agent.agentProfile.cleanupRegistrationTimes' };
      // Sort by subject only. Never cross a split group until it fits, or
      // until a page of that subject alone has been reduced.
      const seek = this.after === undefined ? '' : `FILTER(STR(?s) > "${escapeSparqlLiteral(this.after)}")`;
      const answer = await store.query(`
        SELECT ?s ?o WHERE {
          GRAPH ${sparqlIri(AGENT_REGISTRY_GRAPH)} { ?s ${sparqlIri(predicate)} ?o }
          FILTER(isIRI(?s) && STRSTARTS(STR(?s), "did:dkg:agent:") &&
            STRENDS(STR(?s), "/.well-known/genid/registration") && !isBlank(?o))
          ${seek}
        } ORDER BY STR(?s) LIMIT ${PAGE + 1}
      `, options);
      if (answer.type !== 'bindings') throw new Error('Expected registration time bindings');
      const groups = new Map<string, Quad[]>();
      for (const { s: subject, o: object } of answer.bindings) {
        if (!subject || !object) throw new Error('Incomplete registration time binding');
        const quad = { graph: AGENT_REGISTRY_GRAPH, subject, predicate, object };
        const held = groups.get(subject) ?? [];
        if (isAgentRegistrationTime(quad)) held.push(quad);
        groups.set(subject, held);
      }
      const more = answer.bindings.length > PAGE;
      const split = more && groups.size === 1;
      if (more && !split) groups.delete(answer.bindings[PAGE]!.s!);
      const { insert, remove } = planRegistrationWrites(groups, now);
      // Insert the canonical survivor first. Exact deletes can then be
      // retried after any partial failure without losing the earliest value.
      if (insert.length) await store.insert(insert, options);
      if (remove.length) await store.delete(remove, options);
      if (!more) this.finished = true;
      else if (!split || remove.length <= insert.length) this.after = [...groups.keys()].at(-1);
      return remove.length;
    });
  }
}
