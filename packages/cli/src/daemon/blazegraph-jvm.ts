/**
 * JVM options for the Blazegraph containers that DKG provisions (#2974).
 *
 * Without options the pinned image's JVM sizes its heap by its own default (a
 * quarter of the memory it sees), and an out-of-memory error does not end it:
 * Tomcat can stay up without answering, and `--restart unless-stopped` never
 * fires. A new container therefore gets two options:
 *
 *  - `-Xmx`, which bounds the heap;
 *  - `-XX:+ExitOnOutOfMemoryError`, which ends the JVM at its first
 *    out-of-memory error. The image's process supervisor then stops the
 *    container with the JVM's exit code, and Docker's restart policy starts it
 *    again on the same journal volume.
 *
 * The image's `setenv.sh` hands `TOMCAT_JAVA_OPTS` to Tomcat as `JAVA_OPTS`.
 * The CI Blazegraph lane checks that the options reach the running JVM and
 * that the restart happens (test-live/blazegraph-docker-out-of-memory.test.ts).
 */

/** The pinned image's environment variable that reaches Tomcat's JVM. */
export const BLAZEGRAPH_JAVA_OPTS_VARIABLE = 'TOMCAT_JAVA_OPTS';

/** Sets the heap of a new container, in MiB, in place of the memory rule. */
export const BLAZEGRAPH_HEAP_MB_VARIABLE = 'DKG_BLAZEGRAPH_HEAP_MB';

/** Share of the memory Docker runs containers in that the heap gets by default. */
export const BLAZEGRAPH_HEAP_MEMORY_SHARE = 0.4;
export const BLAZEGRAPH_MIN_HEAP_MB = 2048;
export const BLAZEGRAPH_MAX_HEAP_MB = 8192;

const MIB = 2 ** 20;

/**
 * The heap that `DKG_BLAZEGRAPH_HEAP_MB` asks for, used as given, or undefined
 * when it is unset or blank. Anything other than a whole number of MiB above 0
 * throws, so that a value such as `6g` or `6e3` never becomes another heap.
 */
export function parseBlazegraphHeapOverride(value: string | undefined): number | undefined {
  const raw = value?.trim();
  if (!raw) return undefined;
  const heapMb = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(heapMb) || heapMb <= 0) {
    throw new Error(
      `${BLAZEGRAPH_HEAP_MB_VARIABLE} must be a whole number of MiB above 0, such as 4096; got "${raw}".`,
    );
  }
  return heapMb;
}

/** 40% of `memoryBytes`, kept within 2–8 GiB; the minimum when the memory is unknown. */
export function blazegraphHeapMbForMemory(memoryBytes: number): number {
  if (!Number.isFinite(memoryBytes) || memoryBytes <= 0) return BLAZEGRAPH_MIN_HEAP_MB;
  const share = Math.round((BLAZEGRAPH_HEAP_MEMORY_SHARE * memoryBytes) / MIB);
  return Math.min(BLAZEGRAPH_MAX_HEAP_MB, Math.max(BLAZEGRAPH_MIN_HEAP_MB, share));
}

/**
 * The memory Docker runs containers in, from `docker info --format
 * '{{json .MemTotal}}'`: the host's memory on Linux, the virtual machine's
 * under Docker Desktop. Undefined when the output is not a byte count.
 */
export function parseDockerMemTotal(stdout: string): number | undefined {
  const raw = stdout.trim();
  const bytes = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
}

/** The JVM options of a new container whose heap is `heapMb` MiB. */
export function blazegraphJavaOptions(heapMb: number): string {
  return `-Xmx${heapMb}m -XX:+ExitOnOutOfMemoryError`;
}
