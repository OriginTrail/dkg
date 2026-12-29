// delay-setup.mjs: every request to Blazegraph takes $WATCH_DELAY_MS real milliseconds more, like a server that is busier or farther away.
const { fetch } = globalThis, wait = globalThis.setTimeout, base = process.env.LANE_BLAZEGRAPH, ms = Number(process.env.WATCH_DELAY_MS);
globalThis.fetch = async (url, options) => { if (String(url).startsWith(base) && options?.method === 'POST') await new Promise((next) => { wait(next, ms); }); return fetch(url, options); };
