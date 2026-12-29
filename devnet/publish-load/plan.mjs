#!/usr/bin/env node
// plan.mjs [TIMES] [SLOW_MS] [SLOTS] [PARALLEL]: the machines of one run as JSON. "old" is this commit without the change of the store's queue, "new" with it; everything else is the same.
const [times = '', slow = '', slots = '', parallel = ''] = process.argv.slice(2);
const whole = (text, usual, low, high, what) => { const n = Number(text || usual); if (!Number.isInteger(n) || n < low || n > high) throw new Error(`${what}: a whole number from ${low} to ${high}`); return n; };
const TIMES = whole(times, 8, 1, 10, 'networks'), SLOW = whole(slow, 40, 0, 500, 'slow store'), SLOTS = whole(slots, 0, 0, 16, 'slots'), PARALLEL = whole(parallel, 8, 1, 32, 'parallel');
// Old and new in turns, so that both meet the same hour.
console.log(JSON.stringify(Array.from({ length: TIMES }, (_, i) => ['old', 'new'].map((version) => ({ name: `load-${version}-${i + 1}`, version, slow: SLOW, slots: SLOTS, parallel: PARALLEL }))).flat()));
