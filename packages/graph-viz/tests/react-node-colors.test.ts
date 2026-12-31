// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GraphModel } from '../src/core/graph-model.js';
import { PrefixManager } from '../src/core/prefix-manager.js';
import { StyleEngine } from '../src/core/style-engine.js';

// The canvas is replaced; the graph model and the style engine are the real ones.
const state = vi.hoisted(() => ({ viz: null as any, mounts: 0 }));
vi.mock('../src/core/rdf-graph-viz.js', () => ({ RdfGraphViz: class {
  model = new GraphModel();
  styleEngine: StyleEngine;
  refresh = vi.fn(); destroy = vi.fn(); applyView = vi.fn();
  constructor(_container: unknown, options: any) {
    this.styleEngine = new StyleEngine(options.style, new PrefixManager());
    state.viz = this;
    state.mounts += 1;
  }
  on() { return () => {}; }
  loadTriples(triples: any[]) { this.model.addTriples(triples); }
  setStyle(style: any) { this.styleEngine.setStyle(style); }
} }));
import { RdfGraph } from '../src/react/RdfGraph.js';

const TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const triples = (...subjects: string[]) => subjects.map((subject) => ({ subject, predicate: TYPE, object: 'urn:Thing' }));
const color = (id: string) => state.viz.styleEngine.getNodeColor(state.viz.model.getNode(id));

let root: Root; let container: HTMLDivElement;
beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  state.mounts = 0;
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });
const render = (data: any[], nodeColors?: Record<string, string>, defaultNodeColor = '#777777') => act(async () => root.render(
  React.createElement(RdfGraph, { data, format: 'triples', options: { style: { defaultNodeColor, ...(nodeColors ? { nodeColors } : {}) } } }),
));

it.each([['an empty set', {}], ['no set', undefined]])('takes earlier node colours off an open graph when it gets %s', async (_name, cleared) => {
  const data = triples('urn:a', 'urn:b');
  await render(data, { 'urn:a': '#59cf67', 'urn:b': '#ff0000' });
  expect([color('urn:a'), color('urn:b')]).toEqual(['#59cf67', '#ff0000']);
  // One tint goes and the other changes.
  await render(data, { 'urn:a': '#0088ff' });
  expect([color('urn:a'), color('urn:b')]).toEqual(['#0088ff', '#777777']);
  await render(data, cleared);
  expect([color('urn:a'), color('urn:b')]).toEqual(['#777777', '#777777']);
  expect(state.mounts).toBe(1);
  expect(state.viz.refresh).toHaveBeenCalled();
});

it('shows only the current node colours after new data and a new style arrive together', async () => {
  await render(triples('urn:a'), { 'urn:a': '#59cf67' });
  await render(triples('urn:a', 'urn:b'), { 'urn:b': '#0088ff' }, '#222222');
  expect([color('urn:a'), color('urn:b')]).toEqual(['#222222', '#0088ff']);
  expect(state.mounts).toBe(1);
});
