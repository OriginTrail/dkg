// watch-plugin.mjs: puts the calls of watch.mjs into two cases of one test file while it is loaded. The checkout does not change.
import { fileURLToPath } from 'node:url';
export const FILE = 'packages/agent/test/rfc64-rollout-authority.integration.test.ts', TITLE = 'converges without reconnect';
const WATCH = fileURLToPath(new URL('./watch.mjs', import.meta.url)), FROM = `${TITLE}, %s', async (`, TO = "  it('leaves a share that has gone since behind";
/** Each part: what it finds, what it writes, and how often it has to be there. */
const PARTS = [
  [/^\s*_case, tookOneOff,\n\s*\) => \{\n/m, (all) => `${all}    __watch.begin(_case);\n`, 1],
  [/ {4}await connectBothWays\(publisher, receiver\);\n/g, (all) => `${all}    __watch.nodes({ publisher, receiver });\n`, 1],
  [/ vi\.useFakeTimers\(\);/g, () => ' __watch.fake(vi);', 1],
  [/ vi\.useRealTimers\(\);/g, () => ' __watch.real();', 1],
  [/ await vi\.advanceTimersByTimeAsync\(100\);/g, () => ' await __watch.advance(100, 3_000);', 1],
  [/ await vi\.advanceTimersByTimeAsync\(30_100\);/g, () => ' await __watch.advance(30_100, 34_000);', 1],
  [/ await Promise\.all\(\[\n\s*publisher\.whenRfc64CatalogResponsibilitiesIdleV1\(\),\n\s*receiver\.whenRfc64CatalogResponsibilitiesIdleV1\(\),\n\s*\]\);/g,
    () => " await __watch.wait('background work of both', Promise.all([publisher.whenRfc64CatalogResponsibilitiesIdleV1(), receiver.whenRfc64CatalogResponsibilitiesIdleV1()]));", 1],
  [/ await (publisher|receiver)\.(awaitInFlight\w+|when\w+)\(\);/g, (_all, node, call) => ` await __watch.wait('${node}: ${call}', ${node}.${call}());`, 12],
  // The case has 60 seconds. It gets more here: a wait that does not end is found by the watch, and a slow one is measured.
  [/ {2}\}, 60_000\);/g, () => '  }, 420_000);', 1],
];
export function changed(code) {
  const start = code.indexOf(FROM), end = code.indexOf(TO, start); if (start < 0 || end < 0) throw new Error('WATCH: the case is not where it was');
  let part = code.slice(start, end);
  for (const [find, write, times] of PARTS) {
    const all = [...part.matchAll(new RegExp(find.source, [...new Set(`${find.flags}g`)].join('')))]; if (all.length !== times) throw new Error(`WATCH: ${find} is there ${all.length} times, not ${times}`);
    part = part.replace(find, write);
  }
  return `import { watch as __watch } from ${JSON.stringify(WATCH)};\n${code.slice(0, start)}${part}${code.slice(end)}`;
}
export const watchPlugin = () => ({ name: 'watch-case', enforce: 'pre', transform: (code, id) => (id.split('?')[0].endsWith(`/${FILE}`) ? { code: changed(code), map: null } : null) });
