#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// The shell owns API calls and retries. This boundary owns JSON transport;
// planning/validation receive parsed inputs and explicit options.
import fs from 'node:fs';

const readJsonLines = file => fs.readFileSync(file, 'utf8').split(/\n+/).filter(Boolean).map(line => JSON.parse(line));
const readState = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const json = value => {
  const stdout = JSON.stringify(value);
  if (stdout === undefined) throw new TypeError('Expected a JSON-serializable command result');
  return { stdout };
};
const line = value => ({ stdout: `${value}\n` });
const status = accepted => ({ exitCode: accepted ? 0 : 1 });
const fields = value => value ? JSON.parse(`{${value}}`) : {};

function planAssets(payload, { extra, namePrefix, nonce, preserveBatch }) {
  const quads = Array.isArray(payload.quads) ? payload.quads : [];
  const rootOf = subject => String(subject || '').split('/.well-known/genid/')[0];
  const slug = value => String(value || 'ka').toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 48) || 'ka';
  const prefix = slug(namePrefix || 'devnet-ka');
  const roots = [...new Set(quads.map(q => rootOf(q.subject)).filter(Boolean))];
  const effectiveRoots = roots.length > 0 ? roots : [prefix];
  const assetRoots = preserveBatch ? [effectiveRoots[0]] : effectiveRoots;
  const assets = assetRoots.map((root, index) => {
    const name = `${prefix}-${nonce}-${index + 1}-${slug(root).slice(0, 24)}`;
    const rootQuads = roots.length > 0 && !preserveBatch ? quads.filter(q => rootOf(q.subject) === root) : quads;
    return {
      name, root, rootEntities: preserveBatch ? effectiveRoots : [root], preserveBatch,
      ...(extra.subGraphName || payload.subGraphName ? { subGraphName: extra.subGraphName || payload.subGraphName } : {}),
      body: { contextGraphId: payload.contextGraphId, name, quads: rootQuads, finalize: true, alsoShareSwm: true,
        ...(payload.subGraphName ? { subGraphName: payload.subGraphName } : {}), ...extra },
    };
  });
  return {
    metadata: { contextGraphId: payload.contextGraphId, totalQuads: quads.length, count: assets.length },
    requests: assets.map(asset => ({
      createBody: asset.body,
      shareEndpoint: `/api/knowledge-assets/${encodeURIComponent(asset.name)}/swm/share`,
      shareBody: { contextGraphId: asset.body.contextGraphId,
        ...(asset.body.subGraphName ? { subGraphName: asset.body.subGraphName } : {}),
        ...(typeof asset.body.awaitCuratorAck === 'boolean' ? { awaitCuratorAck: asset.body.awaitCuratorAck } : {}) },
      pending: pendingAsset(asset),
    })),
  };
}

function acceptsShare(response, resume) {
  return !response.error && !(Array.isArray(response.errors) && response.errors.length > 0)
    && response.swmShared === true && response.publishReady === true
    && typeof response.shareOperationId === 'string' && response.shareOperationId.trim().length > 0
    && Number.isFinite(Number(response.promotedCount)) && Number(response.promotedCount) >= (resume ? 0 : 1);
}

function retriesShare(response, resume) {
  // Retry only the sealed share transition; never recreate an asset.
  return resume ? typeof response.error === 'string' && response.error.length > 0
    : response.created === true && response.status === 'wm-sealed' && !response.error
      && Array.isArray(response.errors) && response.errors.length > 0
      && response.errors.every(entry => entry?.phase === 'swm-share' && typeof entry.error === 'string');
}

function pendingAsset(asset) {
  return { name: asset.name, root: asset.root, rootEntities: asset.rootEntities || [asset.root],
    preserveBatch: Boolean(asset.preserveBatch), ...(asset.subGraphName ? { subGraphName: asset.subGraphName } : {}) };
}

/** Plan every request and its persisted batch metadata before shell-side execution. */
function planPublish(assets, { contextGraphId, clearAfter, extra }) {
  const { subGraphName, ...publishOptions } = extra;
  return {
    count: assets.length,
    roots: assets.some(asset => asset.preserveBatch) ? [] : assets.map(asset => asset.root),
    names: assets.map(asset => asset.name),
    requests: assets.map((asset, index) => {
      const resolvedSubGraphName = subGraphName || asset.subGraphName;
      return {
        endpoint: `/api/knowledge-assets/${encodeURIComponent(asset.name)}/vm/publish`,
        body: { contextGraphId, ...(resolvedSubGraphName ? { subGraphName: resolvedSubGraphName } : {}),
          options: { clearAfter: clearAfter && index === assets.length - 1, ...publishOptions } },
      };
    }),
  };
}

// Small command adapters own file I/O and stdout shape. Domain helpers above
// neither read process globals nor terminate the process.
const commands = {
  'append-pending': { run: (_, { env }) => {
    const state = fs.existsSync(env.STATE_FILE) ? readState(env.STATE_FILE) : {};
    const pendingAssets = (state.pendingAssets || []).concat(readJsonLines(env.ASSETS_FILE));
    fs.writeFileSync(env.STATE_FILE, JSON.stringify({ ...state, allResponses: state.allResponses || [],
      rootEntities: state.rootEntities || [], publishNode: state.publishNode || '',
      assetNames: pendingAssets.map(asset => asset.name), pendingAssets }));
  } },
  'plan-create': { input: true, run: (payload, { env }) => {
    const plan = planAssets(payload, { extra: fields(env.EXTRA_FIELDS), namePrefix: env.NAME_PREFIX,
      nonce: env.NONCE, preserveBatch: env.DEVNET_PUBLISH_PRESERVE_BATCH === '1' });
    fs.writeFileSync(env.PLAN_FILE, [JSON.stringify(plan.metadata),
      ...plan.requests.map(request => [JSON.stringify(request.createBody), request.shareEndpoint,
        JSON.stringify(request.shareBody), JSON.stringify(request.pending)].join('\t')),
    ].join('\n') + '\n');
  } },
  'accept-share': { input: true, onError: () => status(false), run: (response, { env }) => {
    if (!acceptsShare(response, env.RESUME_SHARE === '1')) return status(false);
    fs.appendFileSync(env.RESPONSES_FILE, JSON.stringify(response) + '\n');
  } },
  'retry-share': { input: true, onError: () => status(false), run: (response, { env }) => status(retriesShare(response, env.RESUME_SHARE === '1')) },
  'create-response': { run: (_, { env }) => {
    const meta = JSON.parse(fs.readFileSync(env.PLAN_FILE, 'utf8').split('\n', 1)[0]);
    const responses = readJsonLines(env.RESPONSES_FILE);
    const assets = readJsonLines(env.ASSETS_FILE);
    const names = assets.map(asset => asset.name);
    return json({ triplesWritten: Number(meta.totalQuads), shareOperationId: 'knowledge-assets:' + names.join(','),
      names, rootEntities: [...new Set(assets.flatMap(asset => asset.rootEntities || [asset.root]))], responses });
  } },
  'persist-state': { run: (_, { args }) => {
    fs.writeFileSync(args[0], JSON.stringify({ allResponses: JSON.parse(args[1]), rootEntities: JSON.parse(args[2]),
      publishNode: args[3], assetNames: JSON.parse(args[4]), pendingAssets: JSON.parse(args[5]) }));
  } },
  'load-responses': { run: (_, { args }) => json(readState(args[0]).allResponses || []) },
  'load-roots': { run: (_, { args }) => json(readState(args[0]).rootEntities || []) },
  'load-node': { run: (_, { args }) => ({ stdout: readState(args[0]).publishNode || '' }) },
  'load-names': { run: (_, { args }) => json(readState(args[0]).assetNames || []) },
  'load-pending': { run: (_, { args }) => json(readState(args[0]).pendingAssets || []) },
  // Malformed state is an explicit sentinel, never a fabricated single root.
  'publish-count': { input: true, onError: () => line('PARSE_ERR'), run: arr => line(Array.isArray(arr) ? arr.length : 'PARSE_ERR') },
  'publish-id-at': { input: true, run: (arr, { args }) => line(arr[Number(args[0])].kaId) },
  'publish-id-for-root': { run: (_, { env }) => {
    const all = JSON.parse(env.ALL || '[]');
    const roots = JSON.parse(env.ROOTS || '[]');
    if (roots.length === 0) return { exitCode: 1, stderr: `no root->batch mapping recorded for ${env.ROOT} (single-root publish records no subject; use devnet_publish_ka_id_at instead)\n` };
    const index = roots.indexOf(env.ROOT);
    if (index < 0 || !all[index]) return { exitCode: 1, stderr: `no published batch for root ${env.ROOT}\n` };
    return line(all[index].kaId);
  } },
  'plan-publish': { input: true, empty: '[]', run: (assets, { args }) => {
    const plan = planPublish(assets, { contextGraphId: args[0], clearAfter: args[1] === 'true', extra: fields(args[2]) });
    // One metadata record, then endpoint/body records. URI encoding and JSON
    // escaping keep tabs/newlines inside input values out of this framing.
    return line([
      [plan.count, JSON.stringify(plan.roots), JSON.stringify(plan.names)].join('\t'),
      ...plan.requests.map(request => `${request.endpoint}\t${JSON.stringify(request.body)}`),
    ].join('\n'));
  } },
  'append-response': { run: (_, { args }) => {
    const responses = JSON.parse(args[0]);
    responses.push(JSON.parse(args[1]));
    return line(JSON.stringify(responses));
  } },
};

async function readInput(empty) {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  return JSON.parse(input || empty);
}

const command = process.argv[2];
if (!Object.hasOwn(commands, command)) throw new Error(`Unknown devnet publish command: ${command}`);
const adapter = commands[command];
let result;
try {
  const input = adapter.input ? await readInput(adapter.empty) : undefined;
  result = await adapter.run(input, { args: process.argv.slice(3), env: process.env });
} catch (error) {
  if (!adapter.onError) throw error;
  result = adapter.onError(error);
}
if (result?.stdout !== undefined) process.stdout.write(result.stdout);
if (result?.stderr !== undefined) process.stderr.write(result.stderr);
process.exitCode = result?.exitCode ?? 0;
