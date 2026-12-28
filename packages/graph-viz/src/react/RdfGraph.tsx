import { useRef, useEffect, useState, useCallback, type ReactNode } from 'react';
import { RdfGraphViz } from '../core/rdf-graph-viz.js';
import type { RdfGraphVizConfig, GraphNode } from '../core/types.js';
import type { ViewConfig } from '../core/view-config.js';
import { RdfGraphContext } from './context.js';

/** Supported data formats for the `data` prop */
export type DataFormat = 'ntriples' | 'nquads' | 'turtle' | 'jsonld' | 'triples';

export interface RdfGraphProps {
  /** RDF data string (N-Triples, Turtle, etc.) or triple array */
  data?: string | Array<{ subject: string; predicate: string; object: string }>;
  /** Format of the data prop */
  format?: DataFormat;
  /** Visualization configuration */
  options?: RdfGraphVizConfig;
  /** Declarative view configuration (focal entity, highlights, icons) */
  viewConfig?: ViewConfig;
  /** Called when a node is clicked */
  onNodeClick?: (node: GraphNode) => void;
  /** Called when a node is hovered */
  onNodeHover?: (node: GraphNode) => void;
  /** Called when a node hover ends */
  onNodeUnhover?: (node: GraphNode) => void;
  /** CSS class name for the container div */
  className?: string;
  /** Inline styles for the container div */
  style?: React.CSSProperties;
  /** Run a single zoomToFit after the first data load (does not affect autoFitDisabled) */
  initialFit?: boolean;
  /**
   * URI of a node to pan + zoom the camera to shortly after the initial
   * layout settles. Re-fires whenever this prop changes, so it doubles
   * as "focus the currently selected entity" when the caller supplies
   * a live selection.
   */
  initialFocus?: string;
  /** Child components (can use useRdfGraph hook to access viz instance) */
  children?: ReactNode;
}

/**
 * React wrapper for the RDF Graph Visualization.
 *
 * Manages the RdfGraphViz lifecycle: creates on mount, destroys on unmount.
 * Loads data when the `data` prop changes, applies view config reactively.
 *
 * @example
 * ```tsx
 * <RdfGraph
 *   data={ntriplesString}
 *   format="ntriples"
 *   options={{ labelMode: 'humanized', renderer: '2d' }}
 *   viewConfig={threatViewConfig}
 *   onNodeClick={(node) => console.log(node)}
 * />
 * ```
 */
export function RdfGraph({
  data,
  format = 'ntriples',
  options = {},
  viewConfig,
  initialFit,
  initialFocus,
  onNodeClick,
  onNodeHover,
  onNodeUnhover,
  className,
  style,
  children,
}: RdfGraphProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const vizRef = useRef<RdfGraphViz | null>(null);
  const initialFitDoneRef = useRef(false);
  const [selectedNode, setSelectedNode] = useState<GraphNode | null>(null);
  const [hoveredNode, setHoveredNode] = useState<GraphNode | null>(null);
  const callbacks = useRef({ onNodeClick, onNodeHover, onNodeUnhover });
  callbacks.current = { onNodeClick, onNodeHover, onNodeUnhover };
  const rendering = useRef({ viewConfig, nodeColors: options.style?.nodeColors });
  rendering.current = { viewConfig, nodeColors: options.style?.nodeColors };

  // Create/destroy viz instance
  useEffect(() => {
    if (!containerRef.current) return;

    const viz = new RdfGraphViz(containerRef.current, options);
    vizRef.current = viz;

    // Wire events
    const unsubs: Array<() => void> = [];

    unsubs.push(viz.on('node:click', (node) => {
      setSelectedNode(node);
      callbacks.current.onNodeClick?.(node);
    }));

    unsubs.push(viz.on('node:hover', (node) => {
      setHoveredNode(node);
      callbacks.current.onNodeHover?.(node);
    }));

    unsubs.push(viz.on('node:unhover', (node) => {
      setHoveredNode(null);
      callbacks.current.onNodeUnhover?.(node);
    }));

    unsubs.push(viz.on('background:click', () => {
      setSelectedNode(null);
    }));

    return () => {
      unsubs.forEach((fn) => fn());
      viz.destroy();
      vizRef.current = null;
    };
    // Intentionally only run on mount/unmount. `options.style` is applied
    // reactively below; other options (renderer, labels, sizing) are mount-only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Load data when it changes
  useEffect(() => {
    const viz = vizRef.current;
    if (!viz || !data) return;

    // Clear previous data
    viz.model.clear();
    setSelectedNode(null);
    setHoveredNode(null);
    const controller = new AbortController();

    const loadData = async () => {
      if (typeof data === 'string') {
        switch (format) {
          case 'ntriples':
            await viz.loadNTriples(data, controller.signal);
            break;
          case 'nquads':
            await viz.loadNQuads(data, controller.signal);
            break;
          case 'turtle':
            await viz.loadTurtle(data, controller.signal);
            break;
          case 'jsonld':
            await viz.loadJsonLd(data, controller.signal);
            break;
          default:
            await viz.loadNTriples(data, controller.signal);
        }
      } else if (Array.isArray(data)) {
        viz.loadTriples(data);
      }
      if (controller.signal.aborted) return;

      // Apply per-node color overrides (e.g. trust-level coloring)
      if (rendering.current.nodeColors) {
        viz.styleEngine.replaceNodeColors(rendering.current.nodeColors);
      }

      // Apply view config after loading data
      if (rendering.current.viewConfig) {
        viz.applyView(rendering.current.viewConfig);
      }
    };

    let cancelled = false;
    let fitTimer: ReturnType<typeof setTimeout> | undefined;
    loadData().then(() => {
      if (cancelled) return;
      if (viz && initialFit && !initialFitDoneRef.current) {
        fitTimer = setTimeout(() => {
          if (!cancelled) {
            initialFitDoneRef.current = true;
            viz.zoomToFit();
          }
        }, 300);
      }
    }).catch((err) => {
      if (!cancelled) console.error('[RdfGraph] Error loading data:', err);
    });

    return () => { cancelled = true; controller.abort(); if (fitTimer) clearTimeout(fitTimer); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, format]);

  // Apply view config changes independently (when data hasn't changed)
  const prevViewConfigRef = useRef(viewConfig);
  useEffect(() => {
    const viz = vizRef.current;
    if (!viz || viewConfig === prevViewConfigRef.current) return;
    prevViewConfigRef.current = viewConfig;

    viz.applyView(viewConfig ?? { name: 'Default' });
    viz.refresh();
  }, [viewConfig]);

  // Style follows the prop (a theme switch rebuilds the caller's style):
  // restyle in place instead of remounting. Compared by value, so callers
  // that rebuild an equal options object every render cost nothing.
  // Per-node colours have their own effect below.
  const styleRest = { ...options.style };
  delete styleRest.nodeColors;
  const styleSignature = JSON.stringify(styleRest);
  const appliedStyleRef = useRef(styleSignature);
  useEffect(() => {
    const viz = vizRef.current;
    if (!viz || styleSignature === appliedStyleRef.current) return;
    appliedStyleRef.current = styleSignature;
    viz.setStyle({ ...styleRest, nodeColors: viz.styleEngine.config.nodeColors });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [styleSignature]);

  // The prop holds every per-node colour, so a node that is no longer in it
  // goes back to its class, namespace or default colour.
  useEffect(() => {
    const viz = vizRef.current;
    if (!viz) return;
    viz.styleEngine.replaceNodeColors(options.style?.nodeColors ?? {});
    viz.refresh();
  }, [options.style?.nodeColors]);

  // Camera focus on a specific node. Re-fires whenever `initialFocus`
  // changes — useful for "pan to the selected entity" behaviours where
  // the same RdfGraph instance serves successive entity detail panels.
  // Delay lets force-graph finish its initial alpha decay; without it
  // centerOnNode lands before any layout has happened.
  useEffect(() => {
    if (!initialFocus) return;
    const viz = vizRef.current;
    if (!viz) return;
    const t = setTimeout(() => {
      try { viz.centerOnNode(initialFocus, { durationMs: 600, zoomLevel: 2 }); }
      catch { /* node may not exist in current data — harmless */ }
    }, 550);
    return () => clearTimeout(t);
  }, [initialFocus, data]);

  // Memoized context value
  const contextValue = useCallback(() => ({
    viz: vizRef.current,
    selectedNode,
    hoveredNode,
  }), [selectedNode, hoveredNode]);

  return (
    <RdfGraphContext.Provider value={contextValue()}>
      <div
        ref={containerRef}
        className={className}
        style={{ width: '100%', height: '100%', ...style }}
      />
      {children}
    </RdfGraphContext.Provider>
  );
}
