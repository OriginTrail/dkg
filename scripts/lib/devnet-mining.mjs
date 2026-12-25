// Stops the blocks of a devnet's chain for some time, and never for good.
//
// Without blocks no node of the devnet can finish a transaction, and only a new
// Hardhat node would make them again. So before the mining stops, a small process
// of its own starts. It switches the mining on again when the script that stopped
// it is gone, however it ended, and at the latest after a time limit. When the
// script does it itself, it ends that process.
import { spawn, spawnSync } from 'node:child_process';

/**
 * The mining of the chain at `rpcUrl`. It always goes back to what devnet.sh
 * starts with, a block at each transaction and one per interval, and not to
 * what is found, because that may be left from a run that was cut off.
 * `limitSeconds` has to be longer than any pause of the caller.
 */
export function devnetMining(rpcUrl, { limitSeconds = 90, intervalMs = Number(process.env.HARDHAT_BLOCK_INTERVAL_MS || 1000) } = {}) {
  // The block at the end is for what waits by now, in case the interval is 0.
  const usual = [['evm_setAutomine', [true]], ['evm_setIntervalMining', [Math.max(0, intervalMs)]], ['evm_mine', []]];
  const body = (method, params) => JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  /** The same as a shell script, with the chain's address as its first argument. */
  // Every call is sent, and the script succeeds only when each was accepted: an HTTP 200 whose body names no error.
  // curl itself exits with 0 for both.
  const call = ([method, params]) => `case $(curl -s -m 10 -w '%{http_code}' -H 'content-type: application/json' -d '${body(method, params)}' "$1") in *'"error"'*) refused=1;; *200) ;; *) refused=1;; esac`;
  const script = `refused=0; ${usual.map(call).join('; ')}; [ $refused = 0 ]`;
  let helper = null;

  async function send(method, params) {
    const response = await fetch(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body(method, params), signal: AbortSignal.timeout(10_000) });
    const { error } = await response.json();
    if (error) throw new Error(`${method}: ${error.message}`);
  }
  function endHelper() {
    // The whole group: the shell and what it waits for.
    try { process.kill(-helper.pid, 'SIGKILL'); } catch { /* it has ended */ }
    helper = null;
  }

  return {
    /** From `stop` until the usual mining is back. */
    get stopped() { return helper !== null; },
    /** From here on only `evm_mine` makes a block, with everything that waits for one, whoever sent it. */
    async stop() {
      if (helper) throw new Error('the mining is stopped already');
      helper = spawn('sh', ['-c', `i=0; while [ $i -lt ${limitSeconds} ] && kill -0 ${process.pid}; do sleep 1; i=$((i+1)); done; ${script}`, 'sh', rpcUrl], { detached: true, stdio: 'ignore' });
      helper.unref();
      await send('evm_setIntervalMining', [0]);
      await send('evm_setAutomine', [false]);
    },
    /** Makes blocks as usual again. When that fails, the helper stays and tries it later. */
    async start() {
      if (!helper) return;
      for (const [method, params] of usual) await send(method, params);
      endHelper();
    },
    /** The same without waiting for anything else, for the handler of a signal. The helper stays here, too. */
    startNow() {
      if (helper && spawnSync('sh', ['-c', script, 'sh', rpcUrl], { stdio: 'ignore' }).status === 0) endHelper();
    },
  };
}
