import { metrics as otelMetrics } from '@opentelemetry/api';
import { rebuildMetrics } from '@origintrail-official/dkg-core';

interface Recorded { metric: string; value: number; attributes: Record<string, unknown> }

/** Capture instruments by name through a stand-in meter provider. */
export async function captureMetrics(run: () => Promise<void> | void): Promise<Recorded[]> {
  const recorded: Recorded[] = [];
  const instrument = (metric: string) => {
    const note = (value: number, attributes?: Record<string, unknown>) => {
      recorded.push({ metric, value, attributes: attributes ?? {} });
    };
    return { add: note, record: note };
  };
  const meter = { createGauge: instrument, createCounter: instrument, createHistogram: instrument, createUpDownCounter: instrument };
  otelMetrics.setGlobalMeterProvider({ getMeter: () => meter } as never);
  rebuildMetrics();
  try {
    await run();
    return recorded;
  } finally {
    otelMetrics.disable();
    rebuildMetrics();
  }
}

export const named = (recorded: Recorded[], metric: string) => recorded.filter(entry => entry.metric === metric);
