/**
 * Install one of the bundled starter ontologies (or a custom one) into a
 * newly-created context graph's `meta` sub-graph as the `project-ontology`
 * assertion. Mirrors `scripts/import-ontology.mjs` but runs entirely in
 * the browser via the canonical /api/knowledge-assets/<name>/wm/write +
 * /swm/share endpoints — no new daemon code needed.
 *
 * Each starter ships as a pair of static text files:
 *   - ontology.ttl    — formal Turtle/OWL document (source of truth)
 *   - agent-guide.md  — operational instructions for the agent
 *
 * Both are loaded at build time via Vite's import.meta.glob so the
 * UI bundle has them inline; no runtime fetch needed.
 */
import { buildProjectOntologyTriples } from '@origintrail-official/dkg-core/project-ontology';
import { authHeaders } from '../api.js';
import { HttpError } from '../http.js';

// Local POST helper. The api.ts module's `post` is private; re-using
// `authHeaders` lets us send authenticated JSON to the daemon without
// widening the api.ts surface.
async function post<T = unknown>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const { error, code } = errBody as { error?: string; code?: string };
    throw Object.assign(new HttpError(res.status, error ?? `HTTP ${res.status}`, errBody), { code });
  }
  return res.json() as Promise<T>;
}

// Vite glob imports — relative path reaches up into the mcp-dkg package.
// All .ttl and .md files under templates/ontologies/<name>/ get bundled.
const TTL_FILES = import.meta.glob<string>(
  '../../../../mcp-dkg/templates/ontologies/*/ontology.ttl',
  { query: '?raw', import: 'default', eager: true },
);
const GUIDE_FILES = import.meta.glob<string>(
  '../../../../mcp-dkg/templates/ontologies/*/agent-guide.md',
  { query: '?raw', import: 'default', eager: true },
);

/**
 * Map of available starter slugs to their (ttl, agentGuide) text payloads.
 * Slug = the directory name under templates/ontologies/.
 */
function buildStarterMap(): Record<string, { ttl: string; guide: string }> {
  const map: Record<string, { ttl: string; guide: string }> = {};
  for (const [path, ttl] of Object.entries(TTL_FILES)) {
    const m = path.match(/ontologies\/([^/]+)\/ontology\.ttl$/);
    if (!m) continue;
    const slug = m[1];
    map[slug] = { ttl, guide: '' };
  }
  for (const [path, guide] of Object.entries(GUIDE_FILES)) {
    const m = path.match(/ontologies\/([^/]+)\/agent-guide\.md$/);
    if (!m) continue;
    const slug = m[1];
    if (map[slug]) map[slug].guide = guide;
  }
  return map;
}

const STARTERS = buildStarterMap();

export interface StarterOption {
  slug: string;
  displayName: string;
  description: string;
}

/** Human-readable metadata for the starter picker. Order matters — first
 *  entry is the default for the 'agent' picker mode. */
const STARTER_OPTIONS: StarterOption[] = [
  { slug: 'coding-project', displayName: 'Coding project',
    description: 'Software projects: decisions, tasks, code, GitHub. The v1 reference ontology.' },
  { slug: 'book-research', displayName: 'Book / paper research',
    description: 'Long-form non-fiction: hypotheses, arguments, citations, quotes. Built on BIBO + SPAR.' },
  { slug: 'pkm', displayName: 'Personal knowledge management',
    description: 'Notes, highlights, insights — daily-driver PKM workflow. Composes with SKOS.' },
  { slug: 'scientific-research', displayName: 'Scientific research',
    description: 'Empirical research: hypotheses → experiments → results → reproducibility. Built on PROV-O + DCAT + FaBiO.' },
  { slug: 'narrative-writing', displayName: 'Narrative writing',
    description: 'Fiction or narrative non-fiction: characters, scenes, plot points, themes.' },
];

/** Available starter slugs (for filtering UI / validation). */
export function listStarters(): StarterOption[] {
  return STARTER_OPTIONS.filter((opt) => STARTERS[opt.slug]);
}

/** Get the (ttl, agentGuide) for a starter. */
function getStarter(slug: string): { ttl: string; guide: string } | null {
  return STARTERS[slug] ?? null;
}

/** How a reopen answers when there is no shared version: no seal (discarded, never shared), or no shared contents. */
const NO_SHARED_VERSION = new Set(['UNSEALED_PULL_FROM_BLOCKED', 'PULL_FROM_EMPTY_SOURCE']);

/**
 * Install a starter ontology into the given context graph. Idempotent —
 * re-running with the same starter replaces the assertion.
 *
 * IMPORTANT: `/api/knowledge-assets/:name/wm/write` is **append-only**, not
 * destructive-replace, despite how the old docstring read. Re-running
 * `installOntology` without the `discard` call below would accumulate
 * stale `schema:text`, `dcterms:created`, etc. on the same `project-ontology`
 * assertion (e.g. a switch from `coding-project` to `book-research` would
 * leave both starters' text co-resident). We therefore discard the
 * existing assertion before writing the new quads, the same way
 * `packages/mcp-dkg/src/manifest/publish.ts` does for `project-manifest`.
 * A 404 on first install is expected and swallowed. An ontology that was already
 * shared has no draft: it is reopened first, so that the new one replaces it.
 */
export async function installOntology(
  contextGraphId: string,
  starterSlug: string,
): Promise<{ ontologyUri: string; guideUri: string; tripleCount: number }> {
  const starter = getStarter(starterSlug);
  if (!starter) throw new Error(`Unknown ontology starter '${starterSlug}'. Available: ${Object.keys(STARTERS).join(', ')}`);
  if (!starter.ttl || !starter.guide) {
    throw new Error(`Starter '${starterSlug}' is missing ontology.ttl or agent-guide.md.`);
  }

  await post<{ created?: boolean }>('/api/sub-graph/create', {
    contextGraphId,
    subGraphName: 'meta',
  }).catch((err) => {
    if (!String(err?.message ?? err).includes('already exists')) throw err;
  });

  const { ontologyUri, guideUri, quads } = buildProjectOntologyTriples({
    contextGraphId,
    starterSlug,
    ttl: starter.ttl,
    guide: starter.guide,
  });

  const discard = () => post('/api/knowledge-assets/project-ontology/wm/discard', {
    contextGraphId,
    subGraphName: 'meta',
  });
  await discard().catch(async (err) => {
    if (err?.code === 'KA_WM_LIFECYCLE_REQUIRED') {
      const reopened = await post('/api/knowledge-assets/project-ontology/wm/pull-from', {
        contextGraphId,
        subGraphName: 'meta',
        layer: 'swm',
      }).then(() => true, (error) => {
        if (NO_SHARED_VERSION.has(error?.code)) return false;
        throw error;
      });
      // Without a shared version it was discarded before, and the write starts a new draft.
      // The write itself refuses anything else that can't be replaced.
      if (reopened) await discard();
      return;
    }
    const msg = String(err?.message ?? err);
    if (!/404|not found/i.test(msg)) throw err;
  });

  await post('/api/knowledge-assets/project-ontology/wm/write', {
    contextGraphId,
    subGraphName: 'meta',
    quads,
  });

  // Atomically seal and share the complete ontology KA so subscribed peers see
  // it. Installation must not report success when SWM delivery failed.
  const share = await post<{
    swmShared?: boolean;
    sealed?: boolean;
    publishReady?: boolean;
  }>('/api/knowledge-assets/project-ontology/swm/share', {
    contextGraphId,
    subGraphName: 'meta',
  });
  if (!share.swmShared || !share.sealed || !share.publishReady) {
    throw new Error('The project ontology didn’t reach Shared Working Memory.');
  }

  return { ontologyUri, guideUri, tripleCount: quads.length };
}
