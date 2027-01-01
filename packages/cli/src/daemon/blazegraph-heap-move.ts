/**
 * Moves the Blazegraph container that DKG created onto the bounded heap
 * (`dkg store blazegraph-heap`, #2974).
 *
 * Since 10.2.2 a container that `dkg init` creates runs its Java VM with
 * `-Xmx<heap>m -XX:+ExitOnOutOfMemoryError` (blazegraph-jvm.ts): running out
 * of heap ends the container, and its restart policy starts it again. Docker
 * cannot change a container's environment in place, so a container created
 * before keeps the VM's default heap, on which an out-of-memory error can leave
 * Blazegraph running without answering. Only a new container gets the options,
 * and this module creates one for a container whose journal outlives it:
 *
 *  - The node's store is the container DKG created: `store.backend` is
 *    `blazegraph`, `store.options.managedByDkg` is true, and the endpoint is on
 *    this host's loopback interface. No other store is touched.
 *  - The container mounts its `<name>-data` volume at the image's data path, as
 *    containers created since 10.0.13 do. An older one keeps the journal inside
 *    the container, so removing it would lose the store: it is refused, with
 *    how to copy the journal out first.
 *  - It has the settings the provisioner gives a container, so the new one,
 *    created from the same container spec, has the same settings plus the heap
 *    options. The new one is connected to every other network the old one is
 *    on, with its aliases, addresses, links and driver options there. A setting
 *    the move does not carry, such as an added environment variable, a memory
 *    limit or another runtime, is refused rather than dropped: before anything
 *    changes (blazegraph-container-settings.ts, plannedDifferences), and again
 *    once the new container exists, when every field of its Config and
 *    HostConfig, and every network with its endpoint settings, is compared with
 *    the old one's.
 *
 * One run at a time moves a container. Renaming the old container is the
 * move's lock: Docker renames a container one request at a time, and another
 * run's rename then fails, as the container has the new name already or is
 * gone. A run that does not get it changes nothing. A run that stops part-way
 * leaves the renamed container, which the next plan finds and refuses on.
 *
 * The old container is kept, renamed and without a restart policy, until the
 * new one answers, runs with the planned flags and holds as many statements as
 * the old one did. Otherwise the new one is removed and the old one is put
 * back. A rollback removes only the container its own run created, by its id.
 * Statements are counted with Blazegraph's exact range count (`ESTCARD`),
 * which reads an index rather than the statements.
 */
import {
  blazegraphInspectedSettings, sameSetting,
  containerSettings,
  describePlannedDifference,
  describeSettingDifference,
  networkConnectArgs,
  plannedDifferences,
  settingDifferences,
} from './blazegraph-container-settings.js';
import {
  chooseBlazegraphHeap,
  createBlazegraphContainerSpec,
  sanitiseContainerName,
  waitForBlazegraphReady,
  type BlazegraphContainerSpec,
  type DockerRunner,
} from './blazegraph-docker.js';
import {
  BLAZEGRAPH_HEAP_MB_VARIABLE,
  BLAZEGRAPH_JAVA_OPTS_VARIABLE,
  blazegraphJavaOptions,
  parseBlazegraphHeapOverride,
} from './blazegraph-jvm.js';

const MIB = 2 ** 20;
/** The Java VM rounds its heap up to the heap region size: at most 32 MiB. */
const HEAP_ROUNDING_BYTES = 32 * MIB;
/** Seconds `docker stop` gives Blazegraph to close the journal before it kills it. */
const STOP_GRACE_SECONDS = 120;
/** How long a container that runs may take to answer before it counts as not answering. */
const RUNNING_ANSWER_TIMEOUT_MS = 30_000;
/** Each readiness probe gets its own deadline, so a server that never answers cannot hold one. */
const PROBE_TIMEOUT_MS = 10_000;
const COUNT_TIMEOUT_MS = 120_000;
/** `docker create` pulls the image if it is missing, so it may take a while. */
const CREATE_TIMEOUT_MS = 600_000;
const DOCS = 'docs/use-dkg/storage-sparql-http.md, "Move an existing container onto the bounded heap"';

/** The name the old container has while the new one is checked. */
export function blazegraphHeapMoveBackupName(containerName: string): string {
  return `${containerName}-before-heap-move`;
}

export interface ManagedBlazegraphStore {
  readonly containerName: string;
  readonly namespace: string;
  /** The namespace's SPARQL endpoint. */
  readonly sparqlUrl: string;
  /** `http://<loopback host>:<port>`, where `/bigdata/status` answers. */
  readonly baseUrl: string;
  readonly port: number;
}

export interface BlazegraphHeapMove {
  readonly store: ManagedBlazegraphStore;
  /** The old container's id: every step that changes it names it by id. */
  readonly containerId: string;
  readonly running: boolean;
  readonly heapMb: number;
  /** `docker` arguments that create the new container, stopped: `docker create …`. */
  readonly createArgs: readonly string[];
}

export type BlazegraphHeapMovePlan =
  | { readonly outcome: 'refused'; readonly lines: readonly string[] }
  | { readonly outcome: 'bounded'; readonly lines: readonly string[] }
  | { readonly outcome: 'move'; readonly lines: readonly string[]; readonly move: BlazegraphHeapMove };

/**
 * - `moved`: the new container runs with the bounded heap, and the old one is gone.
 * - `unchanged`: the move stopped before it changed anything, apart from starting a stopped container to count it;
 *   for instance because another run is moving the container.
 * - `restored`: a step failed after the old container was renamed, and the old container runs again as before.
 * - `failed`: a step failed, and the old container could not be put back.
 */
export type BlazegraphHeapMoveOutcome = 'moved' | 'unchanged' | 'restored' | 'failed';

export interface BlazegraphHeapMoveDeps {
  readonly docker: DockerRunner;
  readonly fetch: typeof globalThis.fetch;
  /** Where `DKG_BLAZEGRAPH_HEAP_MB` is read from. */
  readonly env: NodeJS.ProcessEnv;
  /** Memory to size the heap from when Docker does not report its own. */
  readonly totalMemoryBytes: () => number;
  readonly log: (line: string) => void;
  /** How long a container that was just started may take to answer. */
  readonly readyTimeoutMs: number;
  readonly pollIntervalMs: number;
  /** The node's process while it runs: the move needs the node stopped. */
  readonly runningNodePid: () => Promise<number | null>;
}

/** The JVM options a container's `TOMCAT_JAVA_OPTS` holds. */
export interface BlazegraphJavaOptionsState {
  /** The heap `-Xmx` sets, in MiB, when it sets one. */
  readonly heapMb?: number;
  readonly exitsOnOutOfMemory: boolean;
  /** Every other option: DKG sets none. */
  readonly others: readonly string[];
}

const SIZE_UNITS: Readonly<Record<string, number>> = { '': 1, k: 2 ** 10, m: MIB, g: 2 ** 30 };

/** Reads `TOMCAT_JAVA_OPTS` the way the image's shell does: words split on whitespace, the last one winning. */
export function readBlazegraphJavaOptions(value: string): BlazegraphJavaOptionsState {
  let heapMb: number | undefined;
  let exitsOnOutOfMemory = false;
  const others: string[] = [];
  for (const option of value.split(/\s+/u).filter(Boolean)) {
    const heap = /^-Xmx(\d+)([kmg]?)$/iu.exec(option);
    if (heap) heapMb = (Number(heap[1]) * SIZE_UNITS[heap[2].toLowerCase()]) / MIB;
    else if (option === '-XX:+ExitOnOutOfMemoryError') exitsOnOutOfMemory = true;
    else if (option === '-XX:-ExitOnOutOfMemoryError') exitsOnOutOfMemory = false;
    else others.push(option);
  }
  return { ...(heapMb === undefined ? {} : { heapMb }), exitsOnOutOfMemory, others };
}

/** The container behind the node's store, or why the store is not one this command changes. */
export function managedBlazegraphStore(store: unknown): ManagedBlazegraphStore | { readonly refusal: string } {
  const block = record(store);
  const options = record(block.options);
  if (block.backend !== 'blazegraph' || options.managedByDkg !== true) {
    const backend = typeof block.backend === 'string' ? `"${block.backend}"` : 'not set';
    return {
      refusal: `The node's store is not a Blazegraph container that DKG created (store.backend is ${backend}`
        + `${block.backend === 'blazegraph' ? ' and store.options.managedByDkg is not true' : ''}). `
        + 'This command changes only that container. For a Blazegraph you run yourself, add -Xmx and '
        + '-XX:+ExitOnOutOfMemoryError to its Java options.',
    };
  }
  const shape = 'http://127.0.0.1:<port>/bigdata/namespace/<namespace>/sparql';
  let url: URL;
  let namespace: string;
  try {
    url = new URL(String(options.url));
    const match = /^\/bigdata\/namespace\/([^/]+)\/sparql$/u.exec(url.pathname);
    if (url.protocol !== 'http:' || !match) throw new Error('not the endpoint shape');
    namespace = decodeURIComponent(match[1]);
  } catch {
    return { refusal: `store.options.url ${JSON.stringify(options.url)} is not the ${shape} endpoint DKG sets for its container.` };
  }
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    return { refusal: `store.options.url ${url.href} is not on this host's loopback interface, so it is not a container on this host.` };
  }
  const baseUrl = `http://${url.host}`;
  return {
    containerName: sanitiseContainerName(namespace),
    namespace,
    sparqlUrl: `${baseUrl}/bigdata/namespace/${encodeURIComponent(namespace)}/sparql`,
    baseUrl,
    port: Number(url.port || 80),
  };
}

/** What `dkg store blazegraph-heap` would do, changing nothing. */
export async function planBlazegraphHeapMove(store: unknown, deps: BlazegraphHeapMoveDeps): Promise<BlazegraphHeapMovePlan> {
  const resolved = managedBlazegraphStore(store);
  if ('refusal' in resolved) return { outcome: 'refused', lines: [resolved.refusal] };
  let heapOverrideMb: number | undefined;
  try {
    heapOverrideMb = parseBlazegraphHeapOverride(deps.env[BLAZEGRAPH_HEAP_MB_VARIABLE]);
  } catch (error) {
    return { outcome: 'refused', lines: [messageOf(error)] };
  }
  try {
    return await planFor(resolved, heapOverrideMb, deps);
  } catch (error) {
    return { outcome: 'refused', lines: [`Could not inspect "${resolved.containerName}": ${messageOf(error)}.`] };
  }
}

async function planFor(
  store: ManagedBlazegraphStore,
  heapOverrideMb: number | undefined,
  deps: BlazegraphHeapMoveDeps,
): Promise<BlazegraphHeapMovePlan> {
  const name = store.containerName;
  const backupName = blazegraphHeapMoveBackupName(name);
  const [container, backup] = await Promise.all([
    inspectContainer(deps.docker, name),
    inspectContainer(deps.docker, backupName),
  ]);
  if (backup) return { outcome: 'refused', lines: interruptedMoveLines(name, backupName, container !== undefined) };
  if (!container) {
    return {
      outcome: 'refused',
      lines: [`There is no container named "${name}", the name DKG gives the container of namespace "${store.namespace}".`],
    };
  }
  // Keep legacy containers unchanged. A custom probe still fails the full
  // comparison below, just like any other setting outside the managed spec.
  const managed = createBlazegraphContainerSpec(name, store.namespace);
  const probe = blazegraphInspectedSettings(managed.settings(store.port, '')).config.Healthcheck;
  const spec = sameSetting('Config', 'Healthcheck', record(container.info.Config).Healthcheck, probe)
    ? managed : createBlazegraphContainerSpec(name);
  if (!spec.inspectPolicy(container.info).durableStorage) {
    return { outcome: 'refused', lines: journalInContainerLines(name, spec) };
  }
  // By the image ID the container runs, which stays while the container does, even if its name was untagged.
  const image = await inspectImage(deps.docker, String(container.info.Image ?? record(container.info.Config).Image));
  const javaOptions = javaOptionsOf(container.info);
  const differences = plannedDifferences(container.info, {
    spec: blazegraphInspectedSettings(spec.settings(store.port, javaOptions)),
    image: record(image.Config),
    defaultRuntime: await dockerDefaultRuntime(deps.docker),
  }).map(describePlannedDifference);
  const current = readBlazegraphJavaOptions(javaOptions);
  if (current.others.length > 0) {
    differences.push(`${BLAZEGRAPH_JAVA_OPTS_VARIABLE} options DKG does not set: ${current.others.join(' ')}`);
  }
  if (differences.length > 0) {
    return {
      outcome: 'refused',
      lines: [
        `"${name}" is not set up the way DKG sets up its container, so a container that DKG creates would drop these:`,
        ...differences.map((difference) => `  - ${difference}`),
        `Move it by hand instead (${DOCS}).`,
      ],
    };
  }
  if (current.heapMb !== undefined && current.exitsOnOutOfMemory
    && (heapOverrideMb === undefined || heapOverrideMb === current.heapMb)) {
    return {
      outcome: 'bounded',
      lines: [
        `"${name}" already runs with a ${current.heapMb} MiB heap and restarts if Blazegraph runs out of it. Nothing to do.`,
        ...(heapOverrideMb === undefined ? [`To change the heap, set ${BLAZEGRAPH_HEAP_MB_VARIABLE} to a number of MiB and run this again.`] : []),
      ],
    };
  }
  const heap = await chooseBlazegraphHeap(deps.docker, heapOverrideMb, deps.totalMemoryBytes);
  const move: BlazegraphHeapMove = {
    store,
    containerId: container.id,
    running: container.running,
    heapMb: heap.heapMb,
    createArgs: createArgsOf(spec.dockerRunArgs(store.port, blazegraphJavaOptions(heap.heapMb))),
  };
  const statements = container.running
    ? await countStatements(deps.fetch, store.sparqlUrl).then(String, (error) => `not counted (${messageOf(error)})`)
    : 'not counted while the container is stopped';
  return {
    outcome: 'move',
    move,
    lines: [
      `Blazegraph container "${name}" (namespace "${store.namespace}", ${store.baseUrl}):`,
      `  journal: Docker volume "${spec.volumeName}" at ${spec.dataPath}`,
      `  Java options: ${describeJavaOptions(javaOptions, current)}`,
      `  statements: ${statements}`,
      `New heap: ${heap.heapMb} MiB (${heap.basis}), and the container restarts if Blazegraph runs out of it.`,
      ...(current.heapMb !== undefined && current.heapMb !== heap.heapMb && heapOverrideMb === undefined
        ? [`To keep its ${current.heapMb} MiB heap instead, set ${BLAZEGRAPH_HEAP_MB_VARIABLE}=${current.heapMb} and run this again.`]
        : []),
      ...movePlanLines(move, spec, networkConnectArgs(containerSettings(container.info), name)),
    ],
  };
}

function describeJavaOptions(value: string, state: BlazegraphJavaOptionsState): string {
  if (state.heapMb === undefined && !state.exitsOnOutOfMemory) {
    return 'none: the Java VM\'s default heap, and Blazegraph can keep running without answering after it runs out';
  }
  if (!state.exitsOnOutOfMemory) return `${value}: Blazegraph can keep running without answering after it runs out of heap`;
  if (state.heapMb === undefined) return `${value}: the Java VM's default heap`;
  return `${value}: ${BLAZEGRAPH_HEAP_MB_VARIABLE} asks for another heap`;
}

/** The steps of the move, with their `docker` commands. `connects` puts the new container on the old one's other networks. */
function movePlanLines(move: BlazegraphHeapMove, spec: BlazegraphContainerSpec, connects: readonly (readonly string[])[]): string[] {
  const name = move.store.containerName;
  const backupName = blazegraphHeapMoveBackupName(name);
  const create = [move.createArgs, ...connects].map((args) => `docker ${args.map(shellWord).join(' ')}`).join('; ');
  return [
    'With the node stopped, "dkg store blazegraph-heap --apply":',
    `  1. ${move.running ? 'counts' : 'starts the container and counts'} its statements`,
    `  2. keeps it under another name, which also keeps any other run from moving it: docker rename ${name} ${backupName}; docker update --restart no ${backupName}`,
    `  3. creates the new container on the same volume, port and networks, and checks that it has all the old one's settings but the Java options: ${create}`,
    `  4. stops the old container and starts the new one: docker stop -t ${STOP_GRACE_SECONDS} ${backupName}; docker start ${name}`,
    '  5. checks that the new Java VM runs with the heap and the exit flag, and that the statement count is unchanged',
    `  6. removes the old container and its Docker logs, keeping the "${spec.volumeName}" volume: docker rm ${backupName}`,
    'If a check fails, it removes the new container it created and starts the old one again.',
  ];
}

/** `docker run -d <options> <image>` as `docker create <options> <image>`: the same container, not started yet. */
function createArgsOf(runArgs: readonly string[]): string[] {
  const [command, detach, ...options] = runArgs;
  if (command !== 'run' || detach !== '-d') throw new Error(`unexpected container arguments: ${runArgs.join(' ')}`);
  return ['create', ...options];
}

/** Moves the container: see the module comment. Logs each step. */
export async function applyBlazegraphHeapMove(move: BlazegraphHeapMove, deps: BlazegraphHeapMoveDeps): Promise<BlazegraphHeapMoveOutcome> {
  const { docker, log } = deps;
  const name = move.store.containerName;
  const backupName = blazegraphHeapMoveBackupName(name);
  let before: number;
  let started = false;
  const unchanged = (why: string): BlazegraphHeapMoveOutcome => {
    log(`Nothing was changed${started ? `, except that "${name}" was started` : ''}: ${why}.`);
    return 'unchanged';
  };
  try {
    // Someone may have moved or replaced the container since the plan: then the plan no longer holds.
    const planned = await inspectContainer(docker, move.containerId);
    if (planned?.info.Name !== `/${name}`) throw new Error(`"${name}" is not the container the plan was made for any more; run the command again`);
    if (move.running) {
      await answering(move.store, deps, Math.min(RUNNING_ANSWER_TIMEOUT_MS, deps.readyTimeoutMs), () => {});
    } else {
      log(`Starting "${name}" to count its statements.`);
      await mustRun(docker, ['start', move.containerId]);
      started = true;
      await answering(move.store, deps, deps.readyTimeoutMs);
    }
    before = await countStatements(deps.fetch, move.store.sparqlUrl);
    const pid = await deps.runningNodePid();
    if (pid !== null) throw new Error(`the node is running (PID ${pid}); stop it first`);
  } catch (error) {
    return unchanged(messageOf(error));
  }
  log(`"${name}" holds ${before} statements.`);
  // The rename is the move's lock. Docker renames a container one request at a time, so one run gets it, and another
  // run's rename of the same container fails: it has the new name already, or it is gone.
  try {
    await mustRun(docker, ['rename', move.containerId, backupName]);
  } catch (error) {
    return unchanged(`${messageOf(error)}. Another "dkg store blazegraph-heap --apply" may be moving "${name}"; `
      + 'run "dkg store blazegraph-heap" to see where it stands');
  }
  log(`Keeping the old container as "${backupName}".`);
  // The id of the container this run creates: the only one a rollback may remove.
  let created: string | undefined;
  try {
    // Its settings now that this run holds it, which the new container must have too.
    const old = await inspectContainer(docker, move.containerId);
    if (!old) throw new Error('the old container is gone');
    await mustRun(docker, ['update', '--restart', 'no', move.containerId]);
    log(`Creating the new "${name}" with a ${move.heapMb} MiB heap.`);
    // docker create prints the new container's id last, after any image pull.
    created = (await mustRun(docker, move.createArgs, CREATE_TIMEOUT_MS)).stdout.trim().split('\n').at(-1)?.trim() || undefined;
    if (created === undefined) throw new Error('docker create printed no container id');
    for (const connect of networkConnectArgs(containerSettings(old.info), created)) {
      log(`Connecting it to network "${connect.at(-2) ?? ''}".`);
      await mustRun(docker, connect);
    }
    const replacement = await inspectContainer(docker, created);
    if (!replacement) throw new Error(`the new container ${created.slice(0, 12)} is gone`);
    const lost = settingDifferences(containerSettings(old.info), containerSettings(replacement.info));
    if (lost.length > 0) {
      throw new Error(`the new container does not have all the old one's settings: ${lost.map(describeSettingDifference).join('; ')}`);
    }
    log('The new container has all the old one\'s settings but the Java options.');
    log(`Stopping "${backupName}" and starting the new "${name}".`);
    await mustRun(docker, ['stop', '-t', String(STOP_GRACE_SECONDS), move.containerId], (STOP_GRACE_SECONDS + 60) * 1000);
    await mustRun(docker, ['start', created], 120_000);
    await answering(move.store, deps, deps.readyTimeoutMs);
    const flags = await readJvmHeapFlags(docker, created);
    const heapBytes = move.heapMb * MIB;
    if (!flags.exitsOnOutOfMemory || flags.maxHeapBytes === undefined
      || flags.maxHeapBytes < heapBytes || flags.maxHeapBytes >= heapBytes + HEAP_ROUNDING_BYTES) {
      throw new Error(`the new Java VM runs with MaxHeapSize=${flags.maxHeapBytes ?? 'unknown'} and `
        + `${flags.exitsOnOutOfMemory ? '' : 'without '}-XX:+ExitOnOutOfMemoryError, not with a ${move.heapMb} MiB heap and the exit flag`);
    }
    log(`The new Java VM runs with a ${flags.maxHeapBytes / MIB} MiB heap and -XX:+ExitOnOutOfMemoryError.`);
    const after = await countStatements(deps.fetch, move.store.sparqlUrl);
    if (after !== before) throw new Error(`the new container holds ${after} statements, the old one held ${before}`);
    log(`The new container holds ${after} statements, as the old one did.`);
  } catch (error) {
    log(`The move did not finish: ${messageOf(error)}. Putting the old container back.`);
    return await putOldContainerBack(move, deps, created) ? 'restored' : 'failed';
  }
  try {
    await mustRun(docker, ['rm', move.containerId]);
    log(`Removed the old container; the journal stays in the "${createBlazegraphContainerSpec(name).volumeName}" volume.`);
  } catch (error) {
    log(`The move is done, but the old container could not be removed (${messageOf(error)}). Remove it with: docker rm ${backupName}`);
  }
  return 'moved';
}

/**
 * Removes the container this run created, then re-arms, starts and renames the old one. A container with the
 * name that this run did not create is left as it is: another run, or someone else, made it. The old container
 * gets its name back last, as the name is the move's lock: once another run can take it, this one changes nothing.
 */
async function putOldContainerBack(move: BlazegraphHeapMove, deps: BlazegraphHeapMoveDeps, created: string | undefined): Promise<boolean> {
  const { docker, log } = deps;
  const name = move.store.containerName;
  try {
    const holder = await inspectContainer(docker, name);
    if (holder && holder.id !== move.containerId) {
      if (holder.id !== created) throw new Error(`"${name}" is container ${holder.id.slice(0, 12)}, which this run did not create, so it is left as it is`);
      await mustRun(docker, ['rm', '-f', holder.id]);
    }
    const old = await inspectContainer(docker, move.containerId);
    if (!old) throw new Error('the old container is gone');
    await mustRun(docker, ['update', '--restart', 'unless-stopped', move.containerId]);
    if (!old.running) await mustRun(docker, ['start', move.containerId]);
    if (old.info.Name !== `/${name}`) await mustRun(docker, ['rename', move.containerId, name]);
    await answering(move.store, deps, deps.readyTimeoutMs);
    const statements = await countStatements(deps.fetch, move.store.sparqlUrl).then(String, () => 'an unknown number of');
    log(`The old container runs again as "${name}", with ${statements} statements and its old Java options.`);
    return true;
  } catch (error) {
    log(`Could not put the old container back: ${messageOf(error)}.`);
    log(await byHand(move, docker, created).catch((reason: unknown) => `Docker could not be asked what is left: ${messageOf(reason)}.`));
    return false;
  }
}

/** What is left after a failed rollback, and the commands that put the old container back. */
async function byHand(move: BlazegraphHeapMove, docker: DockerRunner, created: string | undefined): Promise<string> {
  const name = move.store.containerName;
  const journal = `The journal is in the "${createBlazegraphContainerSpec(name).volumeName}" volume.`;
  const old = await inspectContainer(docker, move.containerId);
  const holder = await inspectContainer(docker, name);
  if (!old) return `${journal} The old container is gone. Run "dkg store blazegraph-heap" to see what runs as "${name}" now.`;
  const oldName = String(old.info.Name).replace(/^\//u, '');
  if (holder && holder.id !== old.id && holder.id !== created) {
    return `${journal} The old container is "${oldName}", and "${name}" is container ${holder.id.slice(0, 12)}, which this run did not create. `
      + 'Decide which of the two to keep before you start the node.';
  }
  const steps = [
    ...(holder && holder.id === created ? [`docker rm -f ${holder.id.slice(0, 12)}`] : []),
    ...(oldName === name ? [] : [`docker rename ${oldName} ${name}`]),
    `docker update --restart unless-stopped ${name}`,
    `docker start ${name}`,
  ];
  return `${journal} To put the old container back by hand, run: ${steps.join(' && ')}`;
}

function interruptedMoveLines(name: string, backupName: string, newExists: boolean): string[] {
  const putBack = `docker rename ${backupName} ${name} && docker update --restart unless-stopped ${name} && docker start ${name}`;
  const running = 'If "dkg store blazegraph-heap --apply" is still running, let it finish and run this again; otherwise:';
  if (!newExists) {
    return [
      `A move is under way or stopped part-way: the old container is "${backupName}", and there is no "${name}".`,
      running,
      `Put the old container back with: ${putBack}`,
      'Then run this command again.',
    ];
  }
  return [
    `A move is under way or stopped part-way: the old container "${backupName}" is beside "${name}".`,
    running,
    `If "${name}" answers, remove the old one (this keeps the journal volume): docker rm ${backupName}`,
    `To go back to the old one instead: docker rm -f ${name} && ${putBack}`,
  ];
}

function journalInContainerLines(name: string, spec: BlazegraphContainerSpec): string[] {
  return [
    `"${name}" does not keep its journal in the "${spec.volumeName}" volume at ${spec.dataPath}, as containers created `
      + 'before 10.0.13 do not. Its journal is inside the container, so removing or recreating the container would lose the store, '
      + 'and this command does not change it.',
    `Back the journal up before you change anything. With the node stopped, find it: docker exec ${name} find / -name '*.jnl' -not -path '/proc/*'`,
    `then copy it out while the container is stopped: docker stop ${name} && docker cp ${name}:<journal path> <backup folder> && docker start ${name}`,
    `See ${DOCS}.`,
  ];
}

interface InspectedContainer {
  readonly id: string;
  readonly running: boolean;
  readonly info: Record<string, unknown>;
}

async function inspectContainer(docker: DockerRunner, nameOrId: string): Promise<InspectedContainer | undefined> {
  const result = await docker.run(['container', 'inspect', nameOrId], { timeoutMs: 30_000 });
  if (result.exitCode !== 0) {
    if (/no such (container|object)/iu.test(result.stderr)) return undefined;
    throw new Error(`docker container inspect ${nameOrId} failed: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
  }
  const parsed: unknown = JSON.parse(result.stdout);
  const info = record(Array.isArray(parsed) ? parsed[0] : undefined);
  if (typeof info.Id !== 'string') throw new Error(`docker container inspect ${nameOrId} printed no container`);
  return { id: info.Id, running: record(info.State).Running === true, info };
}

/** Docker's default runtime, which a new container gets; undefined when `docker info` does not tell it. */
async function dockerDefaultRuntime(docker: DockerRunner): Promise<string | undefined> {
  const result = await docker.run(['info', '--format', '{{json .DefaultRuntime}}'], { timeoutMs: 30_000 }).catch(() => undefined);
  if (result?.exitCode !== 0) return undefined;
  try {
    const runtime: unknown = JSON.parse(result.stdout);
    return typeof runtime === 'string' && runtime !== '' ? runtime : undefined;
  } catch {
    return undefined;
  }
}

async function inspectImage(docker: DockerRunner, image: string): Promise<Record<string, unknown>> {
  const result = await docker.run(['image', 'inspect', image], { timeoutMs: 30_000 });
  if (result.exitCode !== 0) throw new Error(`docker image inspect ${image} failed: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
  const parsed: unknown = JSON.parse(result.stdout);
  return record(Array.isArray(parsed) ? parsed[0] : undefined);
}

function javaOptionsOf(info: Record<string, unknown>): string {
  const prefix = `${BLAZEGRAPH_JAVA_OPTS_VARIABLE}=`;
  const entry = strings(record(info.Config).Env).filter((value) => value.startsWith(prefix)).pop();
  return entry === undefined ? '' : entry.slice(prefix.length).trim();
}

async function answering(
  store: ManagedBlazegraphStore,
  deps: BlazegraphHeapMoveDeps,
  timeoutMs: number,
  log: (line: string) => void = deps.log,
): Promise<void> {
  const fetch: typeof globalThis.fetch = (input, init) =>
    deps.fetch(input, { ...init, signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
  try {
    await waitForBlazegraphReady({ url: store.baseUrl, fetch, intervalMs: deps.pollIntervalMs, timeoutMs, log });
  } catch {
    throw new Error(`Blazegraph in "${store.containerName}" does not answer at ${store.baseUrl}/bigdata/status after ${Math.round(timeoutMs / 1000)} s`);
  }
}

/** Blazegraph's exact range count of the namespace's statements (`ESTCARD`): an index read. */
async function countStatements(fetch: typeof globalThis.fetch, sparqlUrl: string): Promise<number> {
  const response = await fetch(`${sparqlUrl}?ESTCARD&exact=true`, { signal: AbortSignal.timeout(COUNT_TIMEOUT_MS) });
  const body = await response.text();
  const count = response.ok ? /rangeCount="(\d+)"/u.exec(body)?.[1] : undefined;
  if (count === undefined || !Number.isSafeInteger(Number(count))) {
    throw new Error(`the statement count failed (HTTP ${response.status}: ${body.slice(0, 200).trim()})`);
  }
  return Number(count);
}

async function readJvmHeapFlags(docker: DockerRunner, container: string): Promise<{ maxHeapBytes?: number; exitsOnOutOfMemory: boolean }> {
  const result = await mustRun(docker, ['exec', '-u', 'tomcat', container, 'sh', '-c',
    '"$JAVA_HOME/bin/jcmd" org.apache.catalina.startup.Bootstrap VM.flags']);
  const maxHeap = /-XX:MaxHeapSize=(\d+)/u.exec(result.stdout)?.[1];
  return {
    ...(maxHeap === undefined ? {} : { maxHeapBytes: Number(maxHeap) }),
    exitsOnOutOfMemory: /-XX:\+ExitOnOutOfMemoryError\b/u.test(result.stdout),
  };
}

async function mustRun(docker: DockerRunner, args: readonly string[], timeoutMs = 60_000): Promise<{ stdout: string }> {
  const result = await docker.run(args, { timeoutMs });
  if (result.exitCode !== 0) {
    throw new Error(`docker ${args[0]} exited ${result.exitCode}: ${result.stderr.trim() || '(no output)'}`);
  }
  return result;
}

/** A word as a POSIX shell reads it back: quoted unless it is plain. */
function shellWord(word: string): string {
  return /^[\w@%+=:,./-]+$/u.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
