import type { ClassAppearance, GraphNode, GraphEdge, StyleConfig } from './types.js';
import type { ColorPalette } from './palette.js';
import { PALETTE_DARK } from './palette.js';
import { PrefixManager } from './prefix-manager.js';

/** Auto-assigned namespace colors for common vocabularies */
const NAMESPACE_COLORS: Record<string, string> = {
  'https://schema.org/': '#8b5cf6',          // Purple for schema.org
  'http://www.w3.org/ns/prov#': '#3b82f6',   // Blue for PROV-O
  'http://xmlns.com/foaf/0.1/': '#10b981',   // Emerald for FOAF
  'http://purl.org/dc/terms/': '#f59e0b',    // Amber for Dublin Core
};

const NO_APPEARANCE: ClassAppearance = Object.freeze({});

/**
 * Resolves colors for nodes and edges based on configurable rules.
 *
 * When a ColorPalette is provided, it drives default colors:
 * - defaultNodeColor → palette.primary
 * - defaultEdgeColor → palette.edgeColor
 * - Label/text colors → palette.textPrimary/textSecondary
 *
 * Priority (highest first):
 * 1. Per-class color (matching rdf:type)
 * 2. Per-namespace color (matching namespace of first rdf:type)
 * 3. Default color (from palette or config)
 */
export class StyleEngine {
  private _config: Required<StyleConfig>;
  private _prefixManager: PrefixManager;
  private _palette: ColorPalette;
  private _hasExplicitDefaultNodeColor: boolean;
  private _hasExplicitDefaultEdgeColor: boolean;
  /** classAppearance by its configured keys plus their expansions at
   *  construction. Compact keys whose prefix arrives later (a Turtle
   *  document's @prefix) are matched through `compact()` at lookup time. */
  private _appearance: Map<string, ClassAppearance>;
  private _hasCompactKeys = false;

  constructor(config: StyleConfig | undefined, prefixManager: PrefixManager, palette?: ColorPalette) {
    this._prefixManager = prefixManager;
    this._palette = palette ?? PALETTE_DARK;
    this._config = undefined as unknown as Required<StyleConfig>;
    this._hasExplicitDefaultNodeColor = false;
    this._hasExplicitDefaultEdgeColor = false;
    this._appearance = new Map();
    this.setStyle(config);
  }

  /**
   * Replace the style configuration in place (a theme switch: new class,
   * namespace and predicate colours, appearances, defaults). Per-node colour
   * overrides are kept unless the new config sets them; defaults not set
   * explicitly follow the active palette. The renderer reads the live
   * config, so a repaint is enough: no graph rebuild.
   */
  setStyle(config: StyleConfig | undefined): void {
    this._hasExplicitDefaultNodeColor = config?.defaultNodeColor !== undefined;
    this._hasExplicitDefaultEdgeColor = config?.defaultEdgeColor !== undefined;
    this._config = {
      nodeColors: config?.nodeColors ?? this._config?.nodeColors ?? {},
      classColors: config?.classColors ?? {},
      namespaceColors: config?.namespaceColors ?? {},
      predicateColors: config?.predicateColors ?? {},
      classAppearance: config?.classAppearance ?? {},
      edgeLabelMinZoom: config?.edgeLabelMinZoom ?? 0.3,
      gradient: config?.gradient ?? true,
      gradientIntensity: config?.gradientIntensity ?? 0.3,
      defaultNodeColor: config?.defaultNodeColor ?? this._palette.primary,
      defaultEdgeColor: config?.defaultEdgeColor ?? this._palette.edgeColor,
      edgeWidth: config?.edgeWidth ?? 1.5,
      edgeArrowSize: config?.edgeArrowSize ?? 4,
      borderWidth: config?.borderWidth ?? 1.5,
      fontFamily: config?.fontFamily ?? 'system-ui, -apple-system, sans-serif',
      fontSize: config?.fontSize ?? 11,
    };
    this._appearance = new Map();
    this._hasCompactKeys = false;
    for (const [type, appearance] of Object.entries(this._config.classAppearance)) {
      this._appearance.set(type, appearance);
      this._appearance.set(this._prefixManager.expand(type), appearance);
      if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(type) && type.includes(':')) this._hasCompactKeys = true;
    }
  }

  /** The active color palette */
  get palette(): ColorPalette {
    return this._palette;
  }

  /** Update the active palette (recalculates defaults not explicitly set in config) */
  setPalette(palette: ColorPalette): void {
    this._palette = palette;
    // Only override defaults that weren't explicitly set by the user
    this._config = { ...this._config };
    if (!this._hasExplicitDefaultNodeColor) this._config.defaultNodeColor = palette.primary;
    if (!this._hasExplicitDefaultEdgeColor) this._config.defaultEdgeColor = palette.edgeColor;
  }

  get config(): Readonly<Required<StyleConfig>> {
    return this._config;
  }

  /** Update per-node color overrides (merges with existing) */
  setNodeColors(colors: Record<string, string>): void {
    this._config = { ...this._config, nodeColors: { ...this._config.nodeColors, ...colors } };
  }

  /** Replace all per-node color overrides: a node left out loses its override. */
  replaceNodeColors(colors: Record<string, string>): void {
    this._config = { ...this._config, nodeColors: { ...colors } };
  }

  /** Get the fill color for a node */
  getNodeColor(node: GraphNode): string {
    // 0. Per-node color override (highest priority — used for trust-level coloring)
    const nodeColor = this._config.nodeColors[node.id];
    if (nodeColor) return nodeColor;

    // 1. Check per-class colors (user-supplied, using compact or full URIs)
    for (const type of node.types) {
      const compact = this._prefixManager.compact(type);
      if (compact && this._config.classColors[compact]) {
        return this._config.classColors[compact];
      }
      if (this._config.classColors[type]) {
        return this._config.classColors[type];
      }
    }

    // 2. Check per-namespace colors (user-supplied first, then built-in)
    for (const type of node.types) {
      for (const [ns, color] of Object.entries(this._config.namespaceColors)) {
        const fullNs = this._prefixManager.getNamespace(ns) ?? ns;
        if (type.startsWith(fullNs)) return color;
      }
      // Built-in namespace colors
      for (const [ns, color] of Object.entries(NAMESPACE_COLORS)) {
        if (type.startsWith(ns)) return color;
      }
    }

    // 3. Default
    return this._config.defaultNodeColor;
  }

  /** A node's resolved appearance: each property from the first of its
   *  types that sets it; empty when none of its types is configured. */
  getAppearance(node: GraphNode): ClassAppearance {
    if (this._appearance.size === 0) return NO_APPEARANCE;
    const out: ClassAppearance = {};
    let found = false;
    for (const type of node.types) {
      const a = this._appearance.get(type) ?? this._compactAppearance(type);
      if (!a) continue;
      found = true;
      out.border ??= a.border;
      out.fill ??= a.fill;
      out.shape ??= a.shape;
    }
    return found ? out : NO_APPEARANCE;
  }

  /** A compact-keyed rule for a full type IRI, resolved against the prefixes
   *  known now (so a prefix declared by loaded Turtle counts). */
  private _compactAppearance(type: string): ClassAppearance | undefined {
    if (!this._hasCompactKeys) return undefined;
    const compact = this._prefixManager.compact(type);
    return compact ? this._appearance.get(compact) : undefined;
  }

  /** Get the color for an edge */
  getEdgeColor(edge: GraphEdge): string {
    const compact = this._prefixManager.compact(edge.predicate);
    if (compact && this._config.predicateColors[compact]) {
      return this._config.predicateColors[compact];
    }
    if (this._config.predicateColors[edge.predicate]) {
      return this._config.predicateColors[edge.predicate];
    }
    return this._config.defaultEdgeColor;
  }

  /** Get border color (slightly lighter than fill) */
  getBorderColor(fillColor: string): string {
    return lightenHex(fillColor, 0.3);
  }

  /** Get gradient center color (lighter) */
  getGradientCenter(fillColor: string): string {
    return lightenHex(fillColor, this._config.gradientIntensity);
  }
}

/** Lighten a hex color by a factor (0.0 = no change, 1.0 = white) */
function lightenHex(hex: string, factor: number): string {
  const rgb = hexToRgb(hex);
  if (!rgb) return hex;

  const r = Math.round(rgb.r + (255 - rgb.r) * factor);
  const g = Math.round(rgb.g + (255 - rgb.g) * factor);
  const b = Math.round(rgb.b + (255 - rgb.b) * factor);

  return `#${((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1)}`;
}

function hexToRgb(hex: string): { r: number; g: number; b: number } | null {
  const match = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
  if (!match) return null;
  return {
    r: parseInt(match[1], 16),
    g: parseInt(match[2], 16),
    b: parseInt(match[3], 16),
  };
}
