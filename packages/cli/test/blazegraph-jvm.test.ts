/**
 * The JVM options a provisioned Blazegraph container starts with (#2974).
 *
 * Locks in the heap rule (40% of the memory, kept within 2–8 GiB), the
 * `DKG_BLAZEGRAPH_HEAP_MB` override and the reading of `docker info`. How the
 * provisioner applies them is in blazegraph-docker.test.ts; the real JVM on
 * real Docker is in test-live/blazegraph-docker-out-of-memory.test.ts.
 */
import { describe, it, expect } from 'vitest';
import {
  BLAZEGRAPH_MAX_HEAP_MB,
  BLAZEGRAPH_MIN_HEAP_MB,
  blazegraphHeapMbForMemory,
  blazegraphJavaOptions,
  parseBlazegraphHeapOverride,
  parseDockerMemTotal,
} from '../src/daemon/blazegraph-jvm.js';

const GiB = 2 ** 30;

describe('Blazegraph JVM heap rule', () => {
  it('gives the heap 40% of the memory, kept within 2–8 GiB', () => {
    expect(blazegraphHeapMbForMemory(7.5 * GiB)).toBe(3072);
    expect(blazegraphHeapMbForMemory(8 * GiB)).toBe(3277);
    expect(blazegraphHeapMbForMemory(5 * GiB)).toBe(2048);
    expect(blazegraphHeapMbForMemory(4 * GiB)).toBe(BLAZEGRAPH_MIN_HEAP_MB);
    expect(blazegraphHeapMbForMemory(20 * GiB)).toBe(8192);
    expect(blazegraphHeapMbForMemory(32 * GiB)).toBe(BLAZEGRAPH_MAX_HEAP_MB);
    expect([BLAZEGRAPH_MIN_HEAP_MB, BLAZEGRAPH_MAX_HEAP_MB]).toEqual([2048, 8192]);
  });

  it('falls back to the minimum when the memory is unknown', () => {
    for (const bytes of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(blazegraphHeapMbForMemory(bytes)).toBe(BLAZEGRAPH_MIN_HEAP_MB);
    }
  });

  it('takes DKG_BLAZEGRAPH_HEAP_MB as given, outside 2–8 GiB too', () => {
    expect(parseBlazegraphHeapOverride('6000')).toBe(6000);
    expect(parseBlazegraphHeapOverride('12000')).toBe(12000);
    expect(parseBlazegraphHeapOverride('256')).toBe(256);
    expect(parseBlazegraphHeapOverride(' 4096 ')).toBe(4096);
  });

  it('treats an unset or blank DKG_BLAZEGRAPH_HEAP_MB as not set', () => {
    expect(parseBlazegraphHeapOverride(undefined)).toBeUndefined();
    expect(parseBlazegraphHeapOverride('')).toBeUndefined();
    expect(parseBlazegraphHeapOverride('   ')).toBeUndefined();
  });

  it.each(['6g', '6e3', '0x10', '3.5', '-4', '+4096', '0', '000', 'lots', '9007199254740993'])(
    'refuses DKG_BLAZEGRAPH_HEAP_MB=%s instead of turning it into another heap',
    (value) => {
      expect(() => parseBlazegraphHeapOverride(value)).toThrow(
        `DKG_BLAZEGRAPH_HEAP_MB must be a whole number of MiB above 0, such as 4096; got "${value}".`,
      );
    },
  );

  it('reads the memory Docker reports as a byte count only', () => {
    expect(parseDockerMemTotal('8588804096\n')).toBe(8588804096);
    for (const stdout of ['', 'null', '"8588804096"', '0', '-1', '8.5e9', '<no value>']) {
      expect(parseDockerMemTotal(stdout)).toBeUndefined();
    }
  });

  it('bounds the heap and ends the JVM at its first out-of-memory error', () => {
    expect(blazegraphJavaOptions(3072)).toBe('-Xmx3072m -XX:+ExitOnOutOfMemoryError');
  });
});
