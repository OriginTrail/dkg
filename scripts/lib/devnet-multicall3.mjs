// Puts Multicall3 at its usual address on a devnet's chain:
//
//   node scripts/lib/devnet-multicall3.mjs            places it
//   node scripts/lib/devnet-multicall3.mjs without    fails when the chain has it
//
// The chains of our networks have it, a new Hardhat chain has not. A node sends
// its chain reads in bundles through it, and looks for it at its start and then
// only every ten minutes. So devnet.sh places it before the first node starts.
// The chain is the one on $HARDHAT_PORT.
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';

/** The contract's code, from the fixture that the unit tests of packages/chain use. */
export async function multicall3Code() {
  const source = await readFile(join(ROOT, 'packages/chain/test/fixtures/multicall3-runtime-code.ts'), 'utf8');
  const pieces = /MULTICALL3_RUNTIME_CODE = \[([^\]]*)\]\.join\(''\)/.exec(source)?.[1].match(/(?<=')[0-9a-fx]+(?=')/g);
  const code = pieces?.join('') ?? '';
  if (!/^0x(?:[0-9a-f]{2})+$/.test(code)) throw new Error('the fixture multicall3-runtime-code.ts no longer has the code as a list of hex pieces');
  return code;
}

/** One JSON-RPC request after the other to the devnet's chain. */
export function devnetChain(port = process.env.HARDHAT_PORT || 8545) {
  return async (method, ...params) => {
    const response = await fetch(`http://127.0.0.1:${port}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(30_000),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const { result, error } = await response.json();
    if (error) throw new Error(`${method}: ${error.message}`);
    return result;
  };
}

/** Places the contract unless it is there. Another contract at its address is an error. */
export async function placeMulticall3(rpc) {
  const code = await multicall3Code();
  const there = await rpc('eth_getCode', MULTICALL3, 'latest');
  if (there === code) return 'is there already';
  if (there !== '0x') throw new Error(`the chain has another contract at ${MULTICALL3}`);
  await rpc('hardhat_setCode', MULTICALL3, code);
  if (await rpc('eth_getCode', MULTICALL3, 'latest') !== code) throw new Error(`the chain did not take the code for ${MULTICALL3}`);
  return 'placed';
}

/** For a devnet without the contract. A chain that is already running may have it from an earlier start. */
export async function leaveOutMulticall3(rpc) {
  if (await rpc('eth_getCode', MULTICALL3, 'latest') !== '0x') throw new Error('the running chain has it already. Stop the devnet first to start without it');
  return 'left out, so every chain read goes out by itself';
}

// The checkout may be reached through a link: Node gives this module its real address.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const act = process.argv[2] === 'without' ? leaveOutMulticall3 : placeMulticall3;
  act(devnetChain()).then(
    (how) => console.log(`Multicall3 ${how} (${MULTICALL3})`),
    (error) => { console.error(`Multicall3: ${error.cause?.message ?? error.message}`); process.exitCode = 1; },
  );
}
