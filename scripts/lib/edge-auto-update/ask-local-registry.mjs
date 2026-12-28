// Loaded into the node of scripts/lib/edge-auto-update/check.mjs with
// `--import`. The daemon looks for newer versions at registry.npmjs.org, whatever
// registry npm is set to. Here these requests go to the local registry, and each
// one leaves its time in a file, which shows that the node did look.
import { appendFileSync } from 'node:fs';

const PUBLIC = 'https://registry.npmjs.org/';
const { AUTO_UPDATE_REGISTRY: local, AUTO_UPDATE_REQUESTS: requests } = process.env;
const send = globalThis.fetch;

globalThis.fetch = (input, init) => {
  const url = String(input?.url ?? input);
  const base = [PUBLIC, local].find((address) => url.startsWith(address));
  if (!base) return send(input, init);
  appendFileSync(requests, `${Date.now()}\n`);
  return send(local + url.slice(base.length), init);
};
