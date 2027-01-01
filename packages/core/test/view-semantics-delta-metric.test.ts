import { afterEach, describe, expect, it, vi } from 'vitest';
import { metrics, type MeterProvider } from '@opentelemetry/api';
import { getMetrics, rebuildMetrics } from '../src/telemetry-api.js';
import { recordViewSemanticsDelta } from '../src/view-semantics-delta-metric.js';

const NAME = 'dkg.query.view_semantics_delta';
function provider() {
  const add = vi.fn();
  const createCounter = vi.fn((name: string) => ({ add: name === NAME ? add : vi.fn() }));
  const inert = () => ({ add() {}, record() {} });
  const getMeter = vi.fn(() => ({ createCounter, createHistogram: inert, createGauge: inert, createUpDownCounter: inert }));
  return { add, createCounter, getMeter, provider: { getMeter } as unknown as MeterProvider };
}
function install(node: ReturnType<typeof provider>): void {
  metrics.disable();
  metrics.setGlobalMeterProvider(node.provider);
  rebuildMetrics();
}

describe('recordViewSemanticsDelta', () => {
  afterEach(() => { metrics.disable(); rebuildMetrics(); });

  it('uses the telemetry facade counter and counts each sample by kind on the node meter', () => {
    const node = provider();
    install(node);
    recordViewSemanticsDelta('rows-added');
    recordViewSemanticsDelta('none');
    expect(getMetrics().queryViewSemanticsDelta.add).toBe(node.add);
    expect(node.getMeter).toHaveBeenCalledWith('@origintrail-official/dkg', undefined, undefined);
    expect(node.createCounter.mock.calls.filter(([name]) => name === NAME)).toHaveLength(1);
    expect(node.createCounter).toHaveBeenCalledWith(NAME, expect.objectContaining({ description: expect.any(String) }));
    expect(node.add.mock.calls).toEqual([[1, { kind: 'rows-added' }], [1, { kind: 'none' }]]);
  });

  it('rebinds with all other instruments when telemetry is switched on, off and on again', () => {
    const [first, second] = [provider(), provider()];
    install(first);
    recordViewSemanticsDelta('none');
    metrics.disable();
    rebuildMetrics();
    expect(() => recordViewSemanticsDelta('rows-added')).not.toThrow();
    install(second);
    recordViewSemanticsDelta('rows-added');
    recordViewSemanticsDelta('copies-removed');
    expect(first.add.mock.calls).toEqual([[1, { kind: 'none' }]]);
    expect(second.add.mock.calls).toEqual([[1, { kind: 'rows-added' }], [1, { kind: 'copies-removed' }]]);
    expect(second.createCounter.mock.calls.filter(([name]) => name === NAME)).toHaveLength(1);
  });

  it('records safely into the no-op meter before telemetry is initialized', () => {
    metrics.disable();
    rebuildMetrics();
    expect(() => recordViewSemanticsDelta('none')).not.toThrow();
  });
});
