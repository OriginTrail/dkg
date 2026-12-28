// The temporary Edges of the issue-3251 member-sharing suite
// (scripts/devnet-test-issue-3251-member-sharing.mjs): which node numbers they
// take, how each starts, restarts and stops, who each is on the network, what
// the topology between them is, and the cleanup after them.
//
// Each node is an explicit record: { number, role ('owner' | 'member1' |
// 'member2' | 'feeder'), member (a member of the graphs), subject (how a
// sentence names it), label (`node<N> (<role>)`), relay (the relay a member
// dials the owner through, and the feeder's), overrides (its config from the
// first start), env (its daemon's environment), peerId, agentAddress };
// member 2's also `trace`, the file its node writes its sync admission trace
// to (DKG_SYNC_ADMISSION_TRACE). The feeder, when a fourth node number is
// free, holds the large graph of a later attempt of case 6 and serves it to
// member 2; it runs only while case 6 needs it, fresh for each attempt.
//
// A node's daemon can leave without being asked, and its supervisor starts it
// again with nothing said anywhere; a node that came back can leave a run
// passing. So the suite reads each node's log before its folder goes, says so
// in a note, and keeps what the node left behind. A write it refused meanwhile
// still fails.

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brief, lastLines, waitFor } from './devnet.mjs';
import { connectionsObservation, linksSettling, topologyProblems, workerEnds, workersThatLeft } from '../qa/member-sharing.mjs';

// devnet.sh addnode takes node numbers up to 10 (one Hardhat key each).
export const NODE_CANDIDATES = [7, 8, 9, 10];
// Every temporary node's daemon preloads this: nothing else records how its worker ended.
const EXIT_TRACE = fileURLToPath(new URL('./worker-exit-trace.cjs', import.meta.url));
const WORKER_EXITS = 'worker-exits.jsonl';
// What a node leaves behind that is worth more than its folder.
const KEPT_LOGS = ['console.log', 'daemon.log', 'sync-admissions.jsonl', WORKER_EXITS, 'worker-stderr.log'];
// Nobody listens on the discard port: a dial of it is refused at once.
const DEAD_DIRECT_ADDRESS = '/ip4/127.0.0.1/tcp/9';
// Every node folder this suite creates carries this file, so that a later run
// can tell a node of its own (left by a run that was killed) from another
// suite's, and remove it. addnode writes it right after it created the folder,
// before the daemon starts, as `<run> <role> starting`; once the node is up it
// reads `<run> <role> started`.
const OWN_MARK = '.issue-3251-member-sharing';

export class TemporaryEdges {
  // idle: may start; ready: author; needs-stop: permanent owner fallback with
  // unresolved shutdown; fallback: no feeder work may be started again.
  #feederState = 'idle';
  /** `log` is { say, note } of the report. */
  constructor(devnet, { stamp, log }) {
    this.devnet = devnet;
    this.stamp = stamp;
    this.log = log;
    this.owner = null;
    this.member1 = null;
    this.member2 = null;
    this.feeder = null;
    // The starts still running, each with what cancels it.
    this.pending = new Map();
  }

  get nodes() { return [this.owner, this.member1, this.member2]; }
  get members() { return [this.member1, this.member2]; }
  /** Allocated nodes whose folders still belong to this run, including a failed or pending start. */
  get claimedNodes() { return [...this.nodes, this.feeder].filter(node => node && this.claims(node)); }
  /** The node that writes case 6's next large graph: the feeder while it runs, else the owner. */
  get largeAuthor() { return this.#feederState === 'ready' ? this.feeder : this.owner; }
  get feederUp() { return this.#feederState === 'ready'; }
  get feederRunning() { return this.#feederState === 'ready' || this.#feederState === 'needs-stop'; }
  /** Whether a node number is one of the temporary nodes. */
  isTemporary(number) {
    return this.nodes.some(node => node?.number === number)
      || (this.feeder?.number === number && this.claims(this.feeder));
  }

  /** The name of the file that marks a node folder as this suite's: a suite built on this class names its own, so that no suite takes another's nodes for its own. */
  get markName() { return OWN_MARK; }

  ownMark(number) { return join(this.devnet.nodeDir(number), this.markName); }

  /** Whether a node's folder carries this run's claim: addnode wrote it there, so this run created the folder. */
  claims(node) {
    try { return readFileSync(this.ownMark(node.number), 'utf8').startsWith(`${this.stamp} `); } catch { return false; }
  }

  /**
   * Stops a node of this suite and removes its folder, but only once nothing
   * listens on its ports any more: a worker that outlives its stop would write
   * the folder again and stay beside every later suite. Returns the problem, or
   * null.
   */
  removeOwnNode(number) {
    const { devnet } = this;
    if (!existsSync(this.ownMark(number))) return `node${number} has no suite claim; it is left as it is`;
    devnet.devnetShSync(['stop-node', String(number)]);
    const end = Date.now() + 30_000;
    while (devnet.nodePorts(number).some(devnet.listening) && Date.now() < end) spawnSync('sleep', ['1']);
    return this.removeStoppedOwnNode(number);
  }

  /** Remove a claimed directory only after its caller has stopped and drained the daemon. */
  removeStoppedOwnNode(number) {
    const { devnet } = this;
    if (!existsSync(this.ownMark(number))) return `node${number} has no suite claim; it is left as it is`;
    const busy = devnet.nodePorts(number).filter(devnet.listening);
    if (busy.length) return `node${number} still listens on port(s) ${busy.join(', ')} after it was stopped; its folder is kept`;
    rmSync(devnet.nodeDir(number), { recursive: true, force: true });
    return null;
  }

  /** Nodes an earlier run of this suite left behind (it was killed, say): stopped and removed, so they cost no node number. */
  reclaimLeftovers() {
    for (const number of NODE_CANDIDATES) {
      if (!existsSync(this.ownMark(number))) continue;
      this.log.note(this.removeOwnNode(number) ?? `removed node${number}, left by an earlier run of this suite`);
    }
  }

  /**
   * Why a node number cannot be used: its folder exists, or its libp2p port is
   * in use. A number whose API port alone is in use gets another one, and is
   * taken only when there is none.
   */
  slotTaken(number) {
    const { devnet } = this;
    if (existsSync(devnet.nodeDir(number))) return 'its folder exists';
    const [apiPort, libp2pPort] = devnet.nodePorts(number);
    if (devnet.listening(libp2pPort)) return `port ${libp2pPort} is in use`;
    if (!devnet.listening(apiPort)) return null;
    const spare = devnet.giveSpareApiPort(number);
    if (spare === null) return `port ${apiPort} is in use, and no other API port is free`;
    this.log.note(`node${number} gets API port ${spare}: ${apiPort} is in use`);
    return null;
  }

  /**
   * The temporary nodes: the first three free numbers of 7, 8, 9, 10 for the
   * owner and the members, and a fourth free one for the feeder; or the three
   * or four of `explicit` (MEMBER_SHARING_NODES), which must all be free.
   * Without a fourth number the owner holds the large graphs itself. An
   * earlier suite can leave a node folder or a running node behind; such a
   * number is left alone. Member 1 reserves on node 1 (`relay1`), member 2
   * and the feeder on node 2 (`relay2`), the owner on both. Returns { taken }
   * or { problem }.
   */
  allocate({ explicit, relay1, relay2 }) {
    const candidates = explicit ? explicit.split(',').map(Number) : NODE_CANDIDATES;
    const free = [];
    const taken = [];
    for (const number of candidates) {
      const why = this.slotTaken(number);
      if (why) taken.push(`node${number}: ${why}`);
      else free.push(number);
    }
    if (explicit ? taken.length > 0 || ![3, 4].includes(free.length) : free.length < 3) {
      return { problem: `no three free node numbers among ${candidates.join(', ')} (${taken.join('; ') || 'MEMBER_SHARING_NODES must name three or four'})` };
    }
    const [owner, member1, member2, feeder] = free;
    const nodeOptions = [process.env.NODE_OPTIONS, `--require ${JSON.stringify(EXIT_TRACE)}`].filter(Boolean).join(' ');
    const record = (number, role, subject, relay, overrides, env = {}) => ({
      number, role, member: role.startsWith('member'), subject, label: `node${number} (${role})`, relay, overrides,
      env: { NODE_OPTIONS: nodeOptions, ...env }, peerId: null, agentAddress: null,
    });
    // Reachable through relays only: the owner through node 1 and node 2, member 1
    // through node 1 (the devnet's relay for an Edge), member 2 through node 2.
    this.owner = record(owner, 'owner', 'the owner', null,
      { preferredRelays: [relay2], announceAddresses: [DEAD_DIRECT_ADDRESS, `${relay1}/p2p-circuit`, `${relay2}/p2p-circuit`] });
    this.member1 = record(member1, 'member1', 'member1', relay1,
      { relay: relay1, announceAddresses: [DEAD_DIRECT_ADDRESS, `${relay1}/p2p-circuit`] });
    // Member 2's sync policy comes from its config (one slot, no queue), but the
    // sync environment variables override a node's config; one inherited from
    // the caller (DKG_SYNC_GLOBAL_MAX_INFLIGHT=8, say) would give it spare
    // slots. So they are pinned to its policy.
    // Case 6 needs to know which admission holds its slot, and when: the node
    // writes its admission trace into its folder. Its catch-up asks one peer at
    // a time, so that the large graph's transfer from the node that holds it
    // is the pull that takes its general slot (busy-member.mjs).
    const trace = join(this.devnet.nodeDir(member2), 'sync-admissions.jsonl');
    this.member2 = {
      ...record(member2, 'member2', 'member2', relay2,
        { relay: relay2, announceAddresses: [DEAD_DIRECT_ADDRESS, `${relay2}/p2p-circuit`], syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 0 },
        {
          DKG_SYNC_GLOBAL_MAX_INFLIGHT: '1', DKG_SYNC_GLOBAL_LIMIT: '1', DKG_SYNC_GLOBAL_QUEUE_LIMIT: '0', DKG_SYNC_ADMISSION_TRACE: trace,
          DKG_CATCHUP_MAX_CONCURRENT_PEERS: '1',
        }),
      trace,
    };
    // The large graphs of case 6's later attempts come from the feeder, which
    // member 2 reaches the way it reaches the owner: through node 2. A node
    // writes more slowly the more it holds, and the owner's writes are among
    // those case 6 waits for, so another large graph does not go to the owner
    // when a feeder can take it.
    this.feeder = feeder === undefined ? null
      : record(feeder, 'feeder', 'the feeder', relay2, { relay: relay2, announceAddresses: [DEAD_DIRECT_ADDRESS, `${relay2}/p2p-circuit`] });
    return { taken };
  }

  /**
   * Starts the feeder and has member 2 dial it; throws when either fails. A
   * feeder member 2 cannot dial is stopped again (feederRunning says whether
   * that worked); the cleanup removes it either way.
   */
  async #startFeeder() {
    try {
      await this.start(this.feeder);
      this.#feederState = 'needs-stop';
      await this.dial(this.member2, this.feeder);
      this.#feederState = 'ready';
    } catch (error) {
      // addnode can launch the daemon before readiness or identity fails.
      // Only our current claim permits rollback; a competing suite stays untouched.
      this.#feederState = this.claims(this.feeder) ? 'needs-stop' : 'fallback';
      await this.#stopFeeder().catch(() => {});
      throw error;
    }
  }

  /** Own the retry lifecycle and return the author; failed activation is never reused. */
  async prepareLargeGraphAuthor(attempt, beforeRelease) {
    if (attempt === 1 || !this.feeder || ['needs-stop', 'fallback'].includes(this.#feederState)) return this.owner;
    try {
      if (this.feederRunning) {
        await beforeRelease();
        await this.#renewFeeder();
      } else await this.#startFeeder();
      return this.feeder;
    } catch (error) {
      this.#feederState = this.feederRunning ? 'needs-stop' : 'fallback';
      this.log.note(`the feeder could not be set up (${error?.message ?? error}): the owner writes the large graphs of case 6's later attempts`);
      return this.owner;
    }
  }

  /**
   * A feeder that failed while it wrote a large graph (one that was fresh has
   * died within seconds): the owner writes from now on, as after a failed
   * activation. It is stopped if it can be; a stop that fails leaves it for
   * finishFeeder.
   */
  async giveUpFeeder(error) {
    this.#feederState = 'needs-stop';
    await this.#stopFeeder().catch(() => {});
    this.log.note(`the feeder failed while it wrote a large graph (${error?.message ?? error}): the owner writes the large graphs of case 6's later attempts; ${this.#keptLogs(this.feeder)}`);
  }

  /** Where this run keeps what its nodes left behind. */
  get #keptDir() { return join(this.devnet.dir, 'issue-3251-member-sharing', this.stamp); }

  /**
   * What a node left behind, before its folder goes (KEPT_LOGS; a feeder that
   * replaced another keeps its own names). Returns the problem, or null.
   */
  #keepLogs(node) {
    try {
      const instance = node.instance > 1 ? `-${node.instance}` : '';
      for (const name of KEPT_LOGS) {
        const file = join(this.devnet.nodeDir(node), name);
        if (!existsSync(file)) continue;
        mkdirSync(this.#keptDir, { recursive: true });
        copyFileSync(file, join(this.#keptDir, `node${node.number}-${node.role}${instance}.${name}`));
      }
      return null;
    } catch (error) {
      return `its logs could not be kept: ${error?.message ?? error}`;
    }
  }

  /** The same, said. */
  #keptLogs(node) { return this.#keepLogs(node) ?? `its logs are kept in ${this.#keptDir}`; }

  /**
   * Says so when a node's daemon left without being asked, as its log shows
   * (workersThatLeft) or as its supervisor saw (workerEnds): a worker that dies
   * before it logs anything leaves a log with no trace of it. Keeps what it
   * left behind. Read once the node is stopped. Returns whether it did.
   */
  #noteWorkersThatLeft(node) {
    const read = name => { try { return readFileSync(join(this.devnet.nodeDir(node), name), 'utf8'); } catch { return ''; } };
    const left = workersThatLeft(read('daemon.log'));
    const ends = workerEnds(read(WORKER_EXITS));
    if (left.length === 0 && ends.length === 0) return false;
    const after = left.map(({ restartedAt }) => (restartedAt ? `its supervisor started it again at ${restartedAt}` : 'it did not start again'));
    const seen = ends.length ? `its supervisor saw ${ends.join(', ')}` : 'how it ended was not recorded';
    this.log.note(`${node.label}: its daemon left without shutting down ${Math.max(left.length, ends.length)} time(s), which this suite did not ask for: ${[...after, seen, this.#keptLogs(node)].join('; ')}`);
    return true;
  }

  /** Audit the outgoing participant before removing evidence; always attempt shutdown twice. */
  async finishFeeder(beforeRelease, failed) {
    if (!this.feederRunning) return;
    try {
      await beforeRelease();
    } finally {
      const error = await this.#stopFeeder().catch(() => this.#stopFeeder()).then(() => null, cause => cause);
      if (error) failed(error);
    }
  }

  async redialFeeder() {
    if (this.largeAuthor === this.feeder) await this.dial(this.member2, this.feeder);
  }

  /**
   * Replaces the feeder with a fresh one on the same number: the one that ran
   * is stopped and its folder removed, with all it held, and a new one starts
   * (startFeeder). A node writes more slowly the more it holds, and its store
   * stalls under the large graphs of several attempts, so each later attempt
   * gets a feeder that holds nothing yet. Throws when it cannot be removed or
   * started.
   */
  async #renewFeeder() {
    const { feeder } = this;
    await this.#stopFeeder();
    if (existsSync(this.devnet.nodeDir(feeder.number))) {
      if (!this.claims(feeder)) throw new Error(`node${feeder.number} is no longer this run's; it is left as it is`);
      this.#noteWorkersThatLeft(feeder);
      const problem = this.removeStoppedOwnNode(feeder.number);
      if (problem) { this.#feederState = 'needs-stop'; throw new Error(problem); }
    }
    // Without its folder the number is free again: another suite may take it
    // before the new feeder's addnode does. Cleanup derives ownership from
    // the current folder claim, so it cannot remove that suite's node.
    feeder.peerId = null;
    feeder.agentAddress = null;
    feeder.instance = (feeder.instance ?? 1) + 1;
    await this.#startFeeder();
  }

  /**
   * Stops a running feeder, so that the cases after case 6 run with the owner
   * and the members alone. A stop that fails leaves it marked running, and
   * stopFeeder may be called again.
   */
  async #stopFeeder() {
    if (!this.feederRunning) return;
    this.#feederState = 'needs-stop';
    if (!this.claims(this.feeder)) {
      throw new Error(`node${this.feeder.number} is no longer this run's; it is left as it is`);
    }
    await this.stop(this.feeder);
    const stopped = await waitFor(async () => {
      const busy = this.devnet.nodePorts(this.feeder.number).filter(this.devnet.listening);
      return { ok: busy.length === 0, busy };
    }, 30_000);
    if (!stopped.ok) throw new Error(`node${this.feeder.number} still listens on port(s) ${stopped.busy.join(', ')} after it was stopped`);
    this.#feederState = 'fallback';
  }

  /**
   * Adds a node with its overrides in place from the first start, and learns
   * who it is. The node is this run's only when this run's addnode created its
   * folder: addnode claims the folder with one mkdir and writes this run's
   * mark into it before the daemon starts, and it never touches a folder that
   * exists. A node whose folder carries the mark is kept for the cleanup, also
   * when its start failed or is interrupted; any other folder (a number
   * another suite took after it was picked) is left as it is.
   */
  async start(node) {
    if (existsSync(this.devnet.nodeDir(node))) {
      throw new Error(`node${node.number} was taken after it was picked: its folder exists, and it is left as it is`);
    }
    const pending = new AbortController();
    this.pending.set(node, pending);
    let added;
    try {
      added = await this.devnet.devnetSh(['addnode', String(node.number), 'edge'], {
        ...node.env,
        DEVNET_ADDNODE_CONFIG_OVERRIDES: JSON.stringify(node.overrides),
        DEVNET_ADDNODE_MARK_NAME: this.markName,
        DEVNET_ADDNODE_MARK_TEXT: `${this.stamp} ${node.role} starting`,
      }, undefined, { signal: pending.signal });
    } finally {
      this.pending.delete(node);
    }
    if (added.status !== 0) {
      throw new Error(`temporary node ${node.number} could not be added (${this.claims(node) ? 'it is removed at the cleanup' : 'its folder, if any, is left as it is'}): ${lastLines(added.output)}`);
    }
    writeFileSync(this.ownMark(node.number), `${this.stamp} ${node.role} started\n`);
    await this.identify(node);
  }

  async identify(node) {
    const up = await waitFor(async () => {
      const status = await this.devnet.api(node, 'GET', '/api/agent/identity', undefined, { timeoutMs: 10_000 });
      return { ok: status.status === 200 && Boolean(status.json?.peerId) && Boolean(status.json?.agentAddress), status };
    }, 120_000, 2000);
    if (!up.ok) throw new Error(`node${node.number} did not report its identity: ${up.status ? brief(up.status) : 'no answer'}`);
    node.peerId = up.status.json.peerId;
    node.agentAddress = up.status.json.agentAddress;
  }

  /** A member dials the owner through its relay; the owner's reservation there may need a moment. */
  dialOwner(member) { return this.dial(member, this.owner); }

  /** A member dials another node through the member's relay, on which that node holds a reservation. */
  async dial(member, to) {
    const multiaddr = `${member.relay}/p2p-circuit/p2p/${to.peerId}`;
    const dialed = await waitFor(async () => {
      const answer = await this.devnet.api(member, 'POST', '/api/connect', { multiaddr }, { timeoutMs: 30_000 });
      return { ok: answer.status === 200 && answer.json?.connected !== false, why: brief(answer) };
    }, 120_000, 3000);
    if (!dialed.ok) throw new Error(`${member.label} could not dial ${to.subject} through the relay: ${dialed.why}`);
  }

  async stop(node) {
    const stopped = await this.devnet.devnetSh(['stop-node', String(node.number)]);
    if (stopped.status !== 0) throw new Error(`${node.subject} could not be stopped: ${lastLines(stopped.output)}`);
  }

  /** Restarts a node (also one that was stopped) with its own environment. */
  async restart(node) {
    const restarted = await this.devnet.devnetSh(['restart-node', String(node.number)], node.env);
    if (restarted.status !== 0) throw new Error(`${node.subject} did not restart: ${lastLines(restarted.output)}`);
    await this.identify(node);
  }

  /** A node's own agent token, for the routes of a private graph. */
  agentToken(node) {
    try {
      const records = Object.values(JSON.parse(readFileSync(join(this.devnet.nodeDir(node), 'agent-keystore.json'), 'utf8')));
      return records.find(record => typeof record?.authToken === 'string')?.authToken ?? '';
    } catch { return ''; }
  }

  /**
   * The peers of this devnet: every node folder's address (`multiaddr`), or
   * its status when that file is missing. A peer outside it (a node an earlier
   * suite left running, say) is nothing the topology accounts for.
   */
  async devnetPeers() {
    const peers = new Set(this.nodes.map(node => node.peerId).filter(Boolean));
    for (const number of this.devnet.nodeNumbers()) {
      const address = this.devnet.multiaddrOf(number);
      const id = address.split('/p2p/').at(-1) || (await this.devnet.api(number, 'GET', '/api/status', undefined, { timeoutMs: 5000 })).json?.peerId;
      if (id) peers.add(id);
    }
    return peers;
  }

  /**
   * The topology every conclusion rests on: each member reaches the owner
   * through a relay only, the members reach each other not at all, and no
   * member is connected to a peer outside the devnet. One reading of each
   * node's connections, all at once; while only one side of a link lists it
   * (linksSettling), they are read again for up to five seconds. Returns the
   * problems, or none.
   */
  async topologyProblems() {
    const { owner, member1, member2 } = this;
    const links = [[member1, owner, 'relayed'], [owner, member1, 'relayed'], [member2, owner, 'relayed'], [owner, member2, 'relayed'], [member1, member2, 'none'], [member2, member1, 'none']];
    const known = await this.devnetPeers();
    const { problems } = await waitFor(async () => {
      const answers = await Promise.all(this.nodes.map(node => this.devnet.api(node, 'GET', '/api/connections')));
      const observations = new Map(this.nodes.map((node, i) => [node.number, connectionsObservation(answers[i].status, answers[i].json)]));
      const problems = topologyProblems({ observations, links, members: this.members, known });
      return { ok: !linksSettling({ observations, links }, problems), problems };
    }, 5_000, 100);
    return problems;
  }

  /**
   * Stops every node this run added and removes it; the logs of a failed run,
   * and of a node whose daemon left without being asked, are kept first. With
   * `keep`, the nodes are left running.
   */
  cleanup({ keep, failed }) {
    // A start still running (the run is being interrupted): it is cancelled,
    // and its node is this run's when addnode got as far as marking its folder.
    for (const pending of this.pending.values()) pending.abort();
    this.pending.clear();
    const claimed = this.claimedNodes;
    if (keep) {
      if (claimed.length) this.log.say(`MEMBER_SHARING_KEEP_NODES=1: node(s) ${claimed.map(node => node.number).join(', ')} left running`);
      return;
    }
    for (const node of claimed) {
      // Only a folder that still carries this run's claim is stopped and
      // removed: a number whose folder this run gave up (a feeder it replaced)
      // may be another suite's by now, and one without a folder has nothing to
      // stop.
      if (!this.claims(node)) {
        if (existsSync(this.devnet.nodeDir(node))) this.log.say(`node${node.number} is not this run's any more; it is left as it is`);
        continue;
      }
      this.devnet.devnetShSync(['stop-node', String(node.number)]);
      if (!this.#noteWorkersThatLeft(node) && failed) {
        const kept = this.#keepLogs(node);
        if (kept) this.log.say(`${node.label}: ${kept}`);
      }
      const problem = this.removeOwnNode(node.number);
      if (problem) this.log.say(problem);
    }
    if (failed && existsSync(this.#keptDir)) this.log.say(`kept the logs of the temporary nodes in ${this.#keptDir}`);
  }
}
