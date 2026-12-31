import { describe, it, expect, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { readDaemonSources } from './helpers/read-cli-daemon';

const UI_DIR = resolve(__dirname, '..', 'src', 'ui');

function readFile(rel: string): string {
  if (rel === 'styles.css') return readStylesSources();
  return readRawFile(rel);
}

function readRawFile(rel: string): string {
  return readFileSync(resolve(UI_DIR, rel), 'utf-8');
}

function readTree(rel: string): string {
  const dir = resolve(UI_DIR, rel);
  return readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      const child = `${rel}/${entry.name}`;
      return entry.isDirectory() ? readTree(child) : readRawFile(child);
    })
    .join('\n');
}

function readStylesSources(): string {
  return [
    readRawFile('styles.css'),
    readTree('styles'),
  ].join('\n');
}

function readProductionUiSources(rel = ''): string {
  const dir = resolve(UI_DIR, rel);
  return readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((entry) => {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) return child === 'dev' ? [] : [readProductionUiSources(child)];
      return /\.tsx?$/.test(entry.name) ? [readRawFile(child)] : [];
    })
    .join('\n');
}

function readPanelRightSources(): string {
  return [
    readRawFile('components/Shell/PanelRight.tsx'),
    readTree('components/Shell/PanelRight'),
  ].join('\n');
}

describe('backward-compatible route redirects', () => {
  it('App.tsx forwards /network to Observability and catch-all to AppShell', () => {
    const app = readFile('App.tsx');
    expect(app).toContain('path="/network"');
    expect(app).toContain('path="*"');
    expect(app).toContain('AppShell');
    expect(app).toContain('NetworkRoute');
  });
});

describe('V10 CSS layout selectors', () => {
  const css = readFile('styles.css');

  it('includes .v10-center-tabs selector', () => {
    expect(css).toMatch(/\.v10-center-tabs\s*\{/);
  });

  it('includes .v10-center-tab selector', () => {
    expect(css).toMatch(/\.v10-center-tab\s*[\{,]/);
  });

  it('includes .v10-app and .v10-app-body selectors', () => {
    expect(css).toMatch(/\.v10-app\s*\{/);
    expect(css).toMatch(/\.v10-app-body\s*\{/);
  });

  it('pins the app shell to the viewport so side panel toggles cannot strand scroll state', () => {
    const appRule = css.match(/\.v10-app\s*\{([\s\S]*?)\}/)?.[1] ?? '';
    expect(appRule).toContain('position: fixed;');
    expect(appRule).toContain('inset: 0;');
    expect(appRule).toContain('height: 100dvh;');
    expect(appRule).toContain('overflow: hidden;');
  });

  it('keeps PCA section actions right-aligned when section headers wrap', () => {
    expect(css).toMatch(/\.v10-pca-section-head\s*>\s*div:first-child\s*\{[\s\S]*?flex:\s*1 1 320px/);
    expect(css).toMatch(/\.v10-pca-section-head\s*>\s*\.v10-pca-overview-cta-group\s*\{[\s\S]*?margin-left:\s*auto/);
    expect(css).toMatch(/\.v10-pca-section-head\s*>\s*\.v10-pca-overview-cta-group\s*\{[\s\S]*?justify-content:\s*flex-end/);
  });

  it('includes .v10-panel-left and .v10-panel-right selectors', () => {
    expect(css).toMatch(/\.v10-panel-left\s*\{/);
    expect(css).toMatch(/\.v10-panel-right\s*\{/);
  });

  it('includes .v10-panel-center selector', () => {
    expect(css).toMatch(/\.v10-panel-center/);
  });

  it('includes .v10-chat-messages selector', () => {
    expect(css).toMatch(/\.v10-chat-messages\s*\{/);
  });

  it('includes .v10-agent-input-area selector', () => {
    expect(css).toMatch(/\.v10-agent-input-area\s*\{/);
  });

  it('styles buttons through the design-system variant classes', () => {
    for (const sel of ['.ds-btn.ds-primary', '.ds-btn.ds-ghost', '.ds-btn.ds-danger', '.ds-btn.ds-swm', '.ds-btn.ds-vm', '.ds-btn.ds-sm', '.ds-btn.ds-lg', '.ds-btn.ds-icon']) {
      expect(css).toContain(sel);
    }
  });

  it('includes .v10-header-notif selectors', () => {
    expect(css).toMatch(/\.v10-header-notif/);
  });

  it('includes the design-system .ds-btn selector', () => {
    expect(css).toMatch(/\.ds-btn[\s,{]/);
  });

  it('keeps per-screen button names out of the shared button rules', () => {
    const buttons = css.slice(css.indexOf('/* ══ Button'), css.indexOf('/* ══ Tabs'));
    const rules = buttons.replace(/\/\*[\s\S]*?\*\//g, '').split('}').map(r => r.split('{')[0]).filter(sel => sel.includes('.ds-'));
    for (const sel of rules) expect(sel).not.toMatch(/\.v10-/);
  });
});

describe('V10 fonts and type scale', () => {
  it('uses Instrument Sans for the interface and JetBrains Mono for identifiers (DESIGN.md, Type)', () => {
    const css = readFile('styles.css');
    expect(css).toContain("--font-sans: 'Instrument Sans'");
    expect(css).toContain("--font-mono: 'JetBrains Mono'");
  });

  it('sets the app body on the shared type scale, with an 11px floor', () => {
    const css = readFile('styles.css');
    expect(css).toContain('--fs-micro: 11px');
    expect(css).toContain('--fs-body: 14px');
    expect(css).toMatch(/html, body, #root\s*\{[\s\S]*?font-size:\s*var\(--fs-body\)/);
  });

  it('keeps production inline styles on the shared type scale', () => {
    // Canvas renderer configs take a number and say so in a comment, which this allows.
    expect(readProductionUiSources()).not.toMatch(/fontSize:\s*\d+(?:\.\d+)?(?=\s*[,}])/);
  });
});

describe('header branding', () => {
  const header = readFileSync(resolve(UI_DIR, 'components', 'Shell', 'Header.tsx'), 'utf-8');

  it('shows only the OriginTrail wordmark in the brand position', () => {
    expect(header).toContain('aria-label="OriginTrail"');
    expect(header).toContain('{ORIGINTRAIL_WORDMARK}');
    expect(header).not.toContain('v10-header-logo-text');
    expect(header).not.toContain('powered by');
  });
});

describe('header uses live status', () => {
  const header = readFileSync(resolve(UI_DIR, 'components', 'Shell', 'Header.tsx'), 'utf-8');

  it('header health reads from nodeStatus, not hardcoded values', () => {
    expect(header).not.toMatch(/['"]14 peers['"]/);
    expect(header).toContain('nodeStatus');
    expect(header).toContain('connectedPeers');
  });

  it('the shell polls status and stores it in the agents store', () => {
    expect(readFile('App.tsx')).toContain('useNodeStatusPolling()');
    const hook = readFile('hooks/useNodeState.ts');
    expect(hook).toContain('setNodeStatus');
    expect(hook).toContain('api.fetchStatus()');
  });

  it('header gracefully handles missing status data', () => {
    expect(readFile('hooks/useNodeState.ts')).toMatch(/nodeStatus\?\.connectedPeers\s*\?\?\s*nodeStatus\?\.peerCount/);
  });
});

// Notifications-pane redesign (B2): the dropdown was extracted out of
// Header.tsx into NotificationsBell + NotificationsPane + rows, fed by the
// useNotificationsFeed hook. These structural guards assert the extraction;
// behavioral coverage (approve/deny, read model, states, a11y) lives in the
// dedicated component tests + the QA matrix.
describe('notifications pane extraction', () => {
  const header = readFileSync(resolve(UI_DIR, 'components', 'Shell', 'Header.tsx'), 'utf-8');
  const bell = readFile('components/Shell/NotificationsBell.tsx');
  const pane = readFile('components/Notifications/NotificationsPane.tsx');
  const rows = readFile('components/Notifications/rows.tsx');

  it('Header delegates notifications to <NotificationsBell/> (no inline dropdown)', () => {
    expect(header).toContain('<NotificationsBell');
    // The old inline dropdown internals must be gone from Header.
    expect(header).not.toContain('v10-header-notif-dropdown');
    expect(header).not.toContain('setShowNotifs');
    expect(header).not.toContain('fetchNotifications');
  });

  it('bell renders the unread badge and is a disclosure', () => {
    expect(bell).toContain('v10-header-notif-badge');
    expect(bell).toContain('feed.unread');
    expect(bell).toContain('aria-haspopup');
    expect(bell).toContain('aria-expanded');
  });

  it('bell closes on outside click and on Escape (restoring focus)', () => {
    expect(bell).toContain('mousedown');
    expect(bell).toContain("e.key === 'Escape'");
    expect(bell).toContain('bellRef.current?.focus()');
  });

  it('pane fetches via the scoped feed hook, not the legacy endpoint', () => {
    expect(bell).toContain('useNotificationsFeed');
    expect(pane).not.toContain('fetchNotifications(');
  });

  it('pane renders the two sections + empty/identity-pending/error states', () => {
    expect(pane).toContain('Needs your action');
    expect(pane).toContain('Activity');
    expect(pane).toContain('You’re all caught up.');
    expect(pane).toContain('Verifying access…');
    expect(pane).toContain('Couldn’t load notifications.');
  });

  it('rows cover join request, activity digest, and confirmation kinds', () => {
    expect(rows).toContain('JoinRequestRow');
    expect(rows).toContain('ActivityDigestRow');
    expect(rows).toContain('ConfirmationRow');
    // Date-aware timestamp helper still drives row times (BUG-003).
    expect(rows).toContain('formatNotificationTimestamp');
  });
});

describe('right-rail agent shell replaces Agent hub', () => {
  const app = readFile('App.tsx');
  const panelLeft = readFile('components/Shell/PanelLeft.tsx');
  const panelCenter = readFile('components/Shell/PanelCenter.tsx');
  const panelRight = readPanelRightSources();
  const api = readFile('api.ts');

  it('App has no floating ChatPanel', () => {
    expect(app).not.toContain('ChatPanel');
    expect(app).not.toContain('chat-fab');
  });

  it('App uses V10 shell with three-panel layout', () => {
    expect(app).toContain('v10-app');
    expect(app).toContain('v10-app-body');
    expect(app).toContain('PanelLeft');
    expect(app).toContain('PanelCenter');
    expect(app).toContain('PanelRight');
  });

  it('emits a resize signal after side rail toggles so measured panes recalculate', () => {
    expect(app).toContain("window.dispatchEvent(new Event('resize'))");
    expect(app).toContain('[leftOpen, rightOpen]');
  });

  it('has no Agent hub page (app-agent-hub-route.test.ts covers what the old address opens)', () => {
    expect(panelLeft).not.toContain("id: 'agent-hub'");
    expect(panelLeft).not.toContain('Agent hub');
    expect(panelCenter).not.toContain("activeTabId === 'agent-hub'");
  });

  it('moves connected-agent chat into the right rail with Agents, Network, and Sessions tabs', () => {
    expect(panelRight).toContain("useState<'agents' | 'network' | 'sessions'>('agents')");
    expect(panelRight).toContain('function NetworkTab');
    expect(panelRight).toContain('function SessionsTab');
    expect(panelRight).not.toContain('Assistant');
  });

  it('frontend api keeps memory sessions and local-agent connect helpers', () => {
    expect(api).toContain('fetchMemorySessions');
    expect(api).toContain('connectLocalAgentIntegration');
    expect(api).toContain('streamLocalAgentChat');
    expect(api).not.toContain('/api/chat-assistant');
    expect(api).toContain('/api/memory/sessions');
  });
});

describe('backward-compatible URL redirects (V10 consolidation)', () => {
  const app = readFile('App.tsx');

  // BUG-018: `/settings` and `/observability` are now deep-linkable —
  // they fall through to AppShell where `useShellRouting` opens the
  // matching centre tab. The remaining stale routes (V9 surfaces with
  // no V10 home) still hard-redirect.
  for (const path of ['/agent', '/explorer', '/messages', '/apps/*']) {
    it(`redirects ${path} to /`, () => {
      expect(app).toContain(`path="${path}"`);
      const pattern = new RegExp(`path="${path.replaceAll('*', '\\*')}".*element=\\{<Navigate to="/"`);
      expect(app).toMatch(pattern);
    });
  }

  it('uses replace to avoid pushing redirect onto history', () => {
    const redirectSection = app.slice(app.indexOf('path="/agent"'), app.indexOf('path="*"'));
    expect(redirectSection).toContain('replace');
  });

  it('does NOT redirect /settings — it must open the Settings tab via the shell router (BUG-018)', () => {
    expect(app).not.toMatch(/path="\/settings".*element=\{<Navigate to="\/"/);
    expect(app).toContain('useShellRouting');
  });

  it('exposes /observability as a deep-linkable path (BUG-018)', () => {
    // Places and their addresses live in `lib/tab-target.ts` (one tab model;
    // `tab-routes.ts` maps them to paths); `use-shell-routing.test.ts`
    // exercises deep links and Back/Forward directly.
    const routes = readFileSync(
      resolve(__dirname, '../src/ui/lib/tab-target.ts'),
      'utf-8',
    );
    expect(routes).toContain("'/observability'");
  });
});

describe('retired installable apps framework (V10)', () => {
  // The daemon must not silently 404 the V9 apps surface on upgrade; it should
  // respond with 410 Gone and point operators at the replacement (`dkg integration`).
  const daemon = readDaemonSources();

  it('daemon returns 410 Gone for /api/apps and /apps/* paths', () => {
    expect(daemon).toMatch(/reqUrl\.pathname === "\/api\/apps"/);
    expect(daemon).toMatch(/reqUrl\.pathname\.startsWith\("\/api\/apps\/"\)/);
    expect(daemon).toMatch(/reqUrl\.pathname === "\/apps"/);
    expect(daemon).toMatch(/reqUrl\.pathname\.startsWith\("\/apps\/"\)/);
    expect(daemon).toMatch(/res\.writeHead\(410/);
  });

  it('410 response points operators at the replacement integration CLI', () => {
    expect(daemon).toContain('retired in V10');
    expect(daemon).toContain('dkg integration');
  });
});

describe('header node status', () => {
  const header = readFileSync(resolve(UI_DIR, 'components', 'Shell', 'Header.tsx'), 'utf-8');

  it('derives the status from loaded state, peers and failed checks, not a sync flag', () => {
    expect(readFile('hooks/useNodeState.ts')).toContain('headerNodeStatus(nodeStatus != null, peers, failures)');
    expect(header).not.toContain('nodeStatus?.synced');
  });

  it('draws the status with the shared Badge', () => {
    expect(header).toContain('<Badge tone={nodeState.tone}>');
  });
});

// Notification interactions are exercised by notifications-pane.dom.test.ts.

// NOTE: the dashboard "Import Memories" Quick Action was removed in PR6
// (dashboard revamp). Import still launches from the left sidebar; the
// old import-target-resolution regression guard no longer applies here.

describe('file serving security (daemon)', () => {
  const daemon = readDaemonSources();

  it('uses SAFE_PREVIEW_TYPES allowlist for content types', () => {
    expect(daemon).toContain('SAFE_PREVIEW_TYPES');
  });

  it('does NOT allow text/html inline (XSS vector)', () => {
    const safeTypesMatch = daemon.match(/SAFE_PREVIEW_TYPES = new Set\(\[([\s\S]*?)\]\)/);
    expect(safeTypesMatch).not.toBeNull();
    const safeTypes = safeTypesMatch![1];
    expect(safeTypes).not.toContain('text/html');
    expect(safeTypes).not.toContain('image/svg+xml');
  });

  it('sends nosniff header to prevent MIME sniffing', () => {
    expect(daemon).toContain("'X-Content-Type-Options': 'nosniff'");
  });

  it('uses private cache control', () => {
    expect(daemon).toContain("'Cache-Control': 'private, max-age=3600'");
  });

  it('forces attachment disposition for unsafe types', () => {
    expect(daemon).toMatch(/SAFE_PREVIEW_TYPES\.has\(rawCt\) \? 'inline' : 'attachment'/);
  });
});

describe('FilePreviewModal types aligned with server', () => {
  const modal = readFileSync(resolve(UI_DIR, 'components', 'Modals', 'FilePreviewModal.tsx'), 'utf-8');

  it('does not treat text/html as previewable (XSS vector)', () => {
    const typesMatch = modal.match(/PREVIEWABLE_TYPES[^=]*=\s*\{([\s\S]*?)\}/);
    expect(typesMatch).not.toBeNull();
    const types = typesMatch![1];
    expect(types).not.toContain("'text/html'");
  });

  it('does not treat image/svg+xml as previewable (XSS vector)', () => {
    const typesMatch = modal.match(/PREVIEWABLE_TYPES[^=]*=\s*\{([\s\S]*?)\}/);
    expect(typesMatch).not.toBeNull();
    const types = typesMatch![1];
    expect(types).not.toContain("'image/svg+xml'");
  });

  it('includes safe image types', () => {
    expect(modal).toContain("'image/png': 'image'");
    expect(modal).toContain("'image/jpeg': 'image'");
    expect(modal).toContain("'image/webp': 'image'");
  });
});

describe('fileUrl hash handling', () => {
  const api = readFile('api.ts');

  it('preserves keccak256: prefix in file URLs', () => {
    expect(api).toContain("hash.startsWith('keccak256:')");
  });

  it('preserves sha256: prefix in file URLs', () => {
    expect(api).toContain("hash.startsWith('sha256:')");
  });

  it('defaults bare hashes to sha256: prefix', () => {
    expect(api).toContain('`${BASE}/api/file/${encodeURIComponent(normalizedHash)}${params}`');
  });
});

describe('listAssertions query path', () => {
  it('discovers membership without a view parameter that requires agentAddress', async () => {
    const { listAssertions, invalidateQueryCache } = await import('../src/ui/api.js');
    const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ result: { bindings: [] } })));
    try {
      await listAssertions('compat-scope', 'swm', { includeCounts: false });
      const body = JSON.parse(String(request.mock.calls[0][1]?.body));
      expect(body.contextGraphId).toBe('compat-scope');
      expect(body.view).toBeUndefined();
    } finally { request.mockRestore(); invalidateQueryCache(); }
  });
});

describe('useMemoryEntities hook', () => {
  const hook = readFileSync(resolve(UI_DIR, 'hooks', 'useMemoryEntities.ts'), 'utf-8');
  const memoryLabels = readFileSync(resolve(UI_DIR, 'lib', 'memoryLabels.ts'), 'utf-8');

  it('exports TrustLevel type with three levels', () => {
    expect(hook).toContain("type TrustLevel = 'working' | 'shared' | 'verified'");
  });

  it('builds entity map grouped by subject URI', () => {
    expect(hook).toContain('buildEntities');
    expect(hook).toContain('Map<string, MemoryEntity>');
  });

  it('computes trust level from layer presence', () => {
    expect(hook).toContain("entity.layers.has('verified')");
    expect(hook).toContain("entity.layers.has('shared')");
  });

  it('resolves entity labels from name predicates', () => {
    expect(hook).toContain('MEMORY_LABEL_PREDICATES');
    expect(memoryLabels).toContain('schema.org/name');
    expect(memoryLabels).toContain('rdf-schema#label');
  });

  it('deduplicates triples across layers for graph data', () => {
    expect(hook).toContain('const seen = new Set<string>()');
  });


});

describe('mock detection request fan-out guard', () => {
  const wrapper = readFile('api-wrapper.ts');

  it('deduplicates concurrent mock-mode detection through a shared promise', () => {
    expect(wrapper).toContain('let detectMockModePromise: Promise<boolean> | null = null;');
    expect(wrapper).toContain('if (detectMockModePromise) return detectMockModePromise;');
    expect(wrapper).toContain('detectMockModePromise = (async () => {');
  });
});

describe('memory layer custom query execution', () => {
  const memoryLayerView = readFile('views/MemoryLayerView.tsx');

  it('keeps draft query separate from the active query used by executeQuery', () => {
    expect(memoryLayerView).toContain("const [draftQuery, setDraftQuery] = useState('');");
    expect(memoryLayerView).toContain("const [activeQuery, setActiveQuery] = useState('');");
    expect(memoryLayerView).toContain('const sparql = activeQuery || defaultSparql;');
  });

  it('runs custom query on explicit Run or Enter instead of every keystroke', () => {
    expect(memoryLayerView).toContain('const runQuery = useCallback(() => {');
    expect(memoryLayerView).toContain('onChange={(e) => setDraftQuery(e.target.value)}');
    expect(memoryLayerView).toContain("onKeyDown={(e) => { if (e.key === 'Enter') runQuery(); }}");
    expect(memoryLayerView).toContain('<button className="v10-mlv-run-btn ds-btn ds-primary" onClick={runQuery}>');
  });

  it('keeps the WM default query GRAPH variable top-level AND WM-scoped (scoped-query guard #749 + Codex #944)', () => {
    // Two regressions pinned here:
    //  1. The scoped local-query path rejects a GRAPH *variable* nested in
    //     UNION/OPTIONAL/a sub-group ("GRAPH variables must appear at the top
    //     level of scoped local queries"), so `GRAPH ?g` must never be wrapped
    //     in a UNION/OPTIONAL (the prior shape that broke the WM layer view +
    //     WM→SWM promote flow).
    expect(memoryLayerView).not.toMatch(/UNION\s*\{\s*GRAPH\s+\?/);
    expect(memoryLayerView).not.toMatch(/OPTIONAL\s*\{\s*GRAPH\s+\?/);
    //  2. With `includeContextGraphPartitions` on, a bare prefix FILTER would
    //     let SWM/VM partitions bleed into the WM tab. `?g` must be gated on
    //     the `<cg>/_meta` `dkg:memoryLayer "WM"` marker and read via a
    //     top-level `GRAPH ?g { ?s ?p ?o }`.
    expect(memoryLayerView).toContain('<http://dkg.io/ontology/memoryLayer> "WM"');
    expect(memoryLayerView).toContain('GRAPH ?g { ?s ?p ?o }');
    //  3. The partition opt-in must be gated to the built-in WM query only.
    //     If it leaked to custom queries (just `layer === 'wm'`), an advanced
    //     `GRAPH ?g` typed into the WM tab could enumerate SWM/VM/meta
    //     partitions and escape the WM scope.
    expect(memoryLayerView).toContain("layer === 'wm' && sparql === defaultSparql");
    //  4. Exclude the reserved `meta` namespace by path SHAPE (the profile /
    //     query-catalog drafts live at `<cg>/meta/assertion/…`). Must match the
    //     `/meta/assertion/` bucket, NOT a `/_meta` suffix — the latter would
    //     also drop a valid WM assertion whose name is `_meta`.
    expect(memoryLayerView).toContain('!CONTAINS(STR(?g), "/meta/assertion/")');
    expect(memoryLayerView).not.toContain('STRENDS(STR(?g), "/_meta")');
  });
});

/* ══════════════════════════════════════════
   GRAPH VISUALIZATION
   ══════════════════════════════════════════ */

describe('MemoryLayerView graph visualization', () => {
  const mlv = readFile('views/MemoryLayerView.tsx');

  it('imports RdfGraph and NodePanel via lazy loading', () => {
    expect(mlv).toContain("lazy(() =>");
    expect(mlv).toContain("dkg-graph-viz/react");
    expect(mlv).toMatch(/RdfGraph/);
    expect(mlv).toMatch(/NodePanel/);
  });

  it('has table/graph view mode toggle with ViewMode type', () => {
    expect(mlv).toContain("type ViewMode = 'table' | 'graph'");
    expect(mlv).toContain("viewMode === 'table'");
    expect(mlv).toContain("viewMode === 'graph'");
  });

  it('defaults to graph view', () => {
    expect(mlv).toMatch(/useState<ViewMode>\('graph'\)/);
  });

  it('renders toggle buttons for table and graph', () => {
    expect(mlv).toContain("title=\"Table view\"");
    expect(mlv).toContain("title=\"Graph view\"");
    expect(mlv).toContain("setViewMode('table')");
    expect(mlv).toContain("setViewMode('graph')");
  });

  it('uses LIMIT 1000 for layer overview (not 200)', () => {
    expect(mlv).toContain('LIMIT 1000');
    expect(mlv).toContain('LIMIT 500');
  });

  it('converts SPARQL bindings to triple array for RdfGraph', () => {
    expect(mlv).toContain("format=\"triples\"");
    expect(mlv).toMatch(/subject:.*bv\(row\.s\)/);
    expect(mlv).toMatch(/predicate:.*bv\(row\.p\)/);
    expect(mlv).toMatch(/object:.*bv\(row\.o\)/);
  });

  it('wires onNodeClick to populate SPARQL query', () => {
    expect(mlv).toContain('handleNodeClick');
    expect(mlv).toContain('setActiveQuery');
    expect(mlv).toMatch(/DESCRIBE|SELECT.*\?p \?o WHERE/);
  });

  it('renders NodePanel inside RdfGraph for detail overlay', () => {
    expect(mlv).toContain('<NodePanel');
    expect(mlv).toContain('className="v10-mlv-node-panel ds-card-nested"');
  });

  it('has a Reset button that clears custom queries', () => {
    expect(mlv).toContain("title=\"Reset to full layer overview\"");
    expect(mlv).toContain("setActiveQuery('')");
  });

  it('shows filtered badge when custom query is active', () => {
    expect(mlv).toContain('v10-mlv-graph-info-custom');
    expect(mlv).toContain('filtered');
  });

  it('wraps RdfGraph in Suspense with loading fallback', () => {
    expect(mlv).toContain('<Suspense');
    expect(mlv).toContain('v10-mlv-graph-loading');
  });
});

describe('Graph visualization CSS', () => {
  const css = readFile('styles.css');

  it('has .v10-mlv-view-toggle selector', () => {
    expect(css).toMatch(/\.v10-mlv-view-toggle\s*\{/);
  });

  it('has .v10-mlv-toggle-btn; the active state comes from the segmented control', () => {
    expect(css).toMatch(/\.v10-mlv-toggle-btn\s*\{/);
    expect(css).toMatch(/\.ds-seg-item\.active[^{]*\{/);
  });

  it('has .v10-mlv-graph-container with height', () => {
    expect(css).toMatch(/\.v10-mlv-graph-container\s*\{/);
    expect(css).toMatch(/height:\s*500px/);
  });

  it('has .v10-mlv-node-panel positioned absolutely', () => {
    expect(css).toMatch(/\.v10-mlv-node-panel\s*\{/);
    expect(css).toContain('position: absolute');
  });

  it('has responsive rules for graph containers', () => {
    expect(css).toContain('@media (max-height: 700px)');
    expect(css).toContain('@media (max-width: 720px)');
  });
});
