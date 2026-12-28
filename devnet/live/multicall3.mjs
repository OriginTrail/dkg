// multicall3.mjs <repository>: puts Multicall3 at its usual address on the devnet's chain as soon as that chain answers, before the nodes start.
// The chains of our networks have it, a new Hardhat chain has not; without it a node cannot bundle its reads (it looks once at its start, then every 10 minutes).
import { readFile } from 'node:fs/promises';
const at = '0xcA11bde05977b3631167028862bE2a173976CA11', url = `http://127.0.0.1:${process.env.HARDHAT_PORT || 8545}`, began = Date.now();
const source = await readFile(`${process.argv[2] ?? '.'}/packages/chain/test/fixtures/multicall3-runtime-code.ts`, 'utf8');
const code = (/MULTICALL3_RUNTIME_CODE = \[([^\]]*)\]\.join\(''\)/.exec(source)?.[1].match(/(?<=')[0-9a-fx]+(?=')/g) ?? []).join('');
if (!/^0x(?:[0-9a-f]{2})+$/.test(code)) { console.log('Multicall3: NOT placed, the fixture has no code in the known form'); process.exit(1); }
const rpc = async (method, ...params) => {
  const answer = await (await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(5_000), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
  if (answer.error) throw new Error(`${method}: ${answer.error.message}`);
  return answer.result;
};
let last = 'no answer';
while (Date.now() - began < 1_200_000) {
  try {
    if (await rpc('eth_getCode', at, 'latest') !== code) await rpc('hardhat_setCode', at, code);
    if (await rpc('eth_getCode', at, 'latest') === code) { console.log(`Multicall3: in place after ${((Date.now() - began) / 1000).toFixed(1)} s`); process.exit(0); }
  } catch (error) { last = String(error?.cause?.code ?? error?.message ?? error); }
  await new Promise((done) => { setTimeout(done, 500); });
}
console.log(`Multicall3: NOT placed (${last})`); process.exit(1);
