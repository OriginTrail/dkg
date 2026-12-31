// SPDX-License-Identifier: Apache-2.0
import { DKG_ONTOLOGY, escapeSparqlLiteral, sparqlIri } from '@origintrail-official/dkg-core';
import { rdfLiteralBody } from '@origintrail-official/dkg-rdf-utils';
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
  private probe?: { subject: string; after?: string };

  // An entire page may contain unusable times. Seek distinct lexical
  // values until a usable one can anchor the normal reduction. Sorting
  // lexical values also groups literals that differ only in datatype.
  private async findSurvivor(store: TripleStore, options: QueryOptions, now: number): Promise<number> {
    const { subject, after } = this.probe!;
    const seek = after === undefined ? '' : `FILTER(STR(?v) > "${escapeSparqlLiteral(after)}")`;
    const result = await store.query(`
      SELECT DISTINCT (STR(?v) AS ?o) WHERE {
        GRAPH ${sparqlIri(AGENT_REGISTRY_GRAPH)} { ${sparqlIri(subject)} ${sparqlIri(predicate)} ?v }
        FILTER(isLiteral(?v))
        ${seek}
      } ORDER BY STR(?v) LIMIT ${PAGE}
    `, options);
    if (result.type !== 'bindings') throw new Error('Expected timestamp bindings');
    const values = result.bindings.map(({ o }) => {
      if (!o) throw new Error('Missing timestamp');
      return { graph: AGENT_REGISTRY_GRAPH, subject, predicate, object: o };
    });
    const { insert } = planRegistrationWrites(new Map(), now, new Map([[subject, values]]));
    if (insert.length) {
      this.anchor = insert[0];
      this.probe = undefined;
    } else if (values.length < PAGE) {
      this.after = subject;
      this.probe = undefined;
    } else {
      const last = rdfLiteralBody(values.at(-1)!.object, { plainQuoted: true });
      if (last == null || last === after) throw new Error('No timestamp progress');
      this.probe = { subject, after: last };
    }
    return 0;
  }
  private anchor?: Quad;

  async step(store: TripleStore, now = Date.now()): Promise<number> {
    if (this.finished) return 0;
    return withoutAgentProfileUpdates(store, async () => {
      if (this.finished) return 0;
      const options: QueryOptions = { priority: 'background', source: 'agent.agentProfile.cleanupRegistrationTimes' };
      if (this.probe) return this.findSurvivor(store, options, now);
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
      const more = answer.bindings.length > PAGE;
      const first = answer.bindings[0]?.s;
      const boundary = more ? answer.bindings[PAGE]!.s : undefined;
      const split = more && first === boundary;
      let lastSubject: string | undefined;
      const groups = new Map<string, Quad[]>();
      for (const { s: subject, o: object } of answer.bindings) {
        if (!subject || !object) throw new Error('Incomplete registration time binding');
        if (!split && subject === boundary) break;
        lastSubject = subject;
        const quad = { graph: AGENT_REGISTRY_GRAPH, subject, predicate, object };
        if (!isAgentRegistrationTime(quad)) continue;
        const held = groups.get(subject) ?? [];
        held.push(quad);
        groups.set(subject, held);
      }
      const anchor = split && this.anchor?.subject === first ? this.anchor : undefined;
      const { insert, remove } = planRegistrationWrites(groups, now,
        anchor && groups.has(anchor.subject) ? new Map([[anchor.subject, [anchor]]]) : undefined);
      // Insert the canonical survivor first. Exact deletes can then be
      // retried after any partial failure without losing the earliest value.
      if (insert.length) await store.insert(insert, options);
      if (remove.length) await store.delete(remove, options);
      if (!more) this.finished = true;
      else if (!split || !groups.size) this.after = lastSubject;
      else if (!remove.length) this.probe = { subject: first! };
      // Keep the survivor across split pages, even if unordered results
      // put its stored copy outside the next page.
      this.anchor = split && remove.length ? insert[0] ?? anchor : undefined;
      return remove.length;
    });
  }
}
