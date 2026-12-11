#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Named-KA planning, response validation and legacy-compatible pending-state I/O.
// The shell owns API calls and bounded retries. Commands read JSON on stdin or
// explicit arguments/environment; JavaScript is never interpolated into shell text.
import fs from 'node:fs';

const command = process.argv[2];
// Preserve the old node -e argument numbering at this compatibility boundary.
const argv = [process.argv[0], ...process.argv.slice(3)];
const commands = {
  'append-pending': () => {

    const stateFile = process.env.STATE_FILE;
    const state = fs.existsSync(stateFile)
      ? JSON.parse(fs.readFileSync(stateFile, "utf8"))
      : {};
    const newAssets = fs.readFileSync(process.env.ASSETS_FILE, "utf8")
      .split(/\n+/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const pendingAssets = (state.pendingAssets || []).concat(newAssets);
    fs.writeFileSync(stateFile, JSON.stringify({
      ...state,
      allResponses: state.allResponses || [],
      rootEntities: state.rootEntities || [],
      publishNode: state.publishNode || "",
      assetNames: pendingAssets.map((asset) => asset.name),
      pendingAssets,
    }));
  },
  'plan-create': () => {

    let input = "";
    process.stdin.on("data", c => input += c);
    process.stdin.on("end", () => {
      const payload = JSON.parse(input);
      const extra = process.env.EXTRA_FIELDS ? JSON.parse("{" + process.env.EXTRA_FIELDS + "}") : {};
      const quads = Array.isArray(payload.quads) ? payload.quads : [];
      const rootOf = (subject) => String(subject || "").split("/.well-known/genid/")[0];
      const slug = (value) => String(value || "ka")
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48) || "ka";
      const prefix = slug(process.env.NAME_PREFIX || "devnet-ka");
      const roots = [...new Set(quads.map(q => rootOf(q.subject)).filter(Boolean))];
      const effectiveRoots = roots.length > 0 ? roots : [prefix];
      const preserveBatch = process.env.DEVNET_PUBLISH_PRESERVE_BATCH === "1";
      const assetRoots = preserveBatch ? [effectiveRoots[0]] : effectiveRoots;
      const fd = fs.openSync(process.env.PLAN_FILE, "w");
      try {
        fs.writeSync(fd, JSON.stringify({
          contextGraphId: payload.contextGraphId,
          totalQuads: quads.length,
          count: assetRoots.length,
        }) + "\n");
        for (let index = 0; index < assetRoots.length; index++) {
          const root = assetRoots[index];
          const rootQuads = roots.length > 0
            ? (preserveBatch ? quads : quads.filter(q => rootOf(q.subject) === root))
            : quads;
          const name = `${prefix}-${process.env.NONCE}-${index + 1}-${slug(root).slice(0, 24)}`;
          fs.writeSync(fd, JSON.stringify({
            name,
            root,
            rootEntities: preserveBatch ? effectiveRoots : [root],
            preserveBatch,
            ...(extra.subGraphName || payload.subGraphName ? { subGraphName: extra.subGraphName || payload.subGraphName } : {}),
            body: {
              contextGraphId: payload.contextGraphId,
              name,
              quads: rootQuads,
              finalize: true,
              alsoShareSwm: true,
              ...(payload.subGraphName ? { subGraphName: payload.subGraphName } : {}),
              ...extra,
            },
          }) + "\n");
        }
      } finally {
        fs.closeSync(fd);
      }
    });
  },
  'plan-count': () => {
    let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d).count));
  },
  'asset-body': () => {
    let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>process.stdout.write(JSON.stringify(JSON.parse(d).body)));
  },
  'share-path': () => {
    let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>process.stdout.write("/api/knowledge-assets/"+encodeURIComponent(JSON.parse(d).name)+"/swm/share"));
  },
  'share-body': () => {
    let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>{
      const b=JSON.parse(d);
      process.stdout.write(JSON.stringify({
        contextGraphId:b.contextGraphId,
        ...(b.subGraphName ? {subGraphName:b.subGraphName} : {}),
        ...(typeof b.awaitCuratorAck === "boolean" ? {awaitCuratorAck:b.awaitCuratorAck} : {}),
      }));
    });
  },
  'accept-share': () => {

    let d=""; process.stdin.on("data", c => d += c);
    process.stdin.on("end", () => {
      try {
        const j = JSON.parse(d);
        if (j.error || (Array.isArray(j.errors) && j.errors.length > 0)) process.exit(1);
        if (j.swmShared !== true) process.exit(1);
        if (j.publishReady !== true) process.exit(1);
        if (typeof j.shareOperationId !== "string" || j.shareOperationId.trim().length === 0) process.exit(1);
        const promoted = Number(j.promotedCount);
        if (!Number.isFinite(promoted) || promoted < (process.env.RESUME_SHARE === "1" ? 0 : 1)) process.exit(1);
        fs.appendFileSync(process.env.RESPONSES_FILE, JSON.stringify(j) + "\n");
      } catch {
        process.exit(1);
      }
    });
  },
  'retry-share': () => {
    let d=""; process.stdin.on("data", c => d += c);
    process.stdin.on("end", () => {
      try {
        const j = JSON.parse(d);
        // A sealed asset can safely retry the share transition by name;
        // never re-run create or depend on human-readable error wording.
        // The loop remains bounded and accepts only a publish-ready share.
        const retryable = process.env.RESUME_SHARE === "1"
          ? typeof j.error === "string" && j.error.length > 0
          : j.created === true && j.status === "wm-sealed"
            && !j.error && Array.isArray(j.errors) && j.errors.length > 0
            && j.errors.every((entry) => entry?.phase === "swm-share" && typeof entry.error === "string");
        process.exit(retryable ? 0 : 1);
      } catch { process.exit(1); }
    });
  },
  'record-pending': () => {

    let input = "";
    process.stdin.on("data", c => input += c);
    process.stdin.on("end", () => {
      const asset = JSON.parse(input);
      fs.appendFileSync(process.env.ASSETS_FILE, JSON.stringify({
        name: asset.name,
        root: asset.root,
        rootEntities: asset.rootEntities || [asset.root],
        preserveBatch: Boolean(asset.preserveBatch),
        ...(asset.subGraphName ? { subGraphName: asset.subGraphName } : {}),
      }) + "\n");
    });
  },
  'create-response': () => {

    const readJsonLines = (file) => fs.readFileSync(file, "utf8")
      .split(/\n+/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const [meta] = readJsonLines(process.env.PLAN_FILE);
    const responses = readJsonLines(process.env.RESPONSES_FILE);
    const assets = readJsonLines(process.env.ASSETS_FILE);
    const names = assets.map((asset) => asset.name);
    const roots = [...new Set(assets.flatMap((asset) => asset.rootEntities || [asset.root]))];
    process.stdout.write(JSON.stringify({
      triplesWritten: Number(meta.totalQuads),
      shareOperationId: "knowledge-assets:" + names.join(","),
      names,
      rootEntities: roots,
      responses,
    }));
  },
  'persist-state': () => {
    fs.writeFileSync(
      argv[1],
      JSON.stringify({
        allResponses: JSON.parse(argv[2]),
        rootEntities: JSON.parse(argv[3]),
        publishNode: argv[4],
        assetNames: JSON.parse(argv[5]),
        pendingAssets: JSON.parse(argv[6]),
      }),
    );
  },
  'load-responses': () => {
    const s = JSON.parse(fs.readFileSync(argv[1], 'utf8'));
    process.stdout.write(JSON.stringify(s.allResponses || []));
  },
  'load-roots': () => {
    const s = JSON.parse(fs.readFileSync(argv[1], 'utf8'));
    process.stdout.write(JSON.stringify(s.rootEntities || []));
  },
  'load-node': () => {
    const s = JSON.parse(fs.readFileSync(argv[1], 'utf8'));
    process.stdout.write(s.publishNode || '');
  },
  'load-names': () => {
    const s = JSON.parse(fs.readFileSync(argv[1], 'utf8'));
    process.stdout.write(JSON.stringify(s.assetNames || []));
  },
  'load-pending': () => {
    const s = JSON.parse(fs.readFileSync(argv[1], 'utf8'));
    process.stdout.write(JSON.stringify(s.pendingAssets || []));
  },
  'publish-count': () => {
    let d=""; process.stdin.on("data",c=>d+=c);
    process.stdin.on("end",()=>{
      try {
        const arr = JSON.parse(d);
        // Honest count — never fabricate 1. An empty batch (0 roots) and a
        // corrupt/unparseable state file are real failures the caller must
        // see, not silently paper over with a phantom single root (same
        // class as the publish-status-gating fix).
        console.log(Array.isArray(arr) ? arr.length : "PARSE_ERR");
      } catch {
        console.log("PARSE_ERR");
      }
    });
  },
  'publish-id-at': () => {
    let d=''; process.stdin.on('data',c=>d+=c);
    process.stdin.on('end',()=>console.log(JSON.parse(d)[Number(argv[1])].kaId));
  },
  'publish-id-for-root': () => {
    const all = JSON.parse(process.env.ALL || "[]");
    const roots = JSON.parse(process.env.ROOTS || "[]");
    const root = process.env.ROOT;
    if (roots.length === 0) {
      console.error(
        "no root->batch mapping recorded for " + root +
        " (single-root publish records no subject; use devnet_publish_ka_id_at instead)",
      );
      process.exit(1);
    }
    const idx = roots.indexOf(root);
    if (idx < 0 || !all[idx]) {
      console.error("no published batch for root " + root);
      process.exit(1);
    }
    console.log(all[idx].kaId);
  },
  'pending-count': () => {
    let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.parse(d || "[]").length))
  },
  'pending-roots': () => {
    let d=""; process.stdin.on("data",c=>d+=c);
    process.stdin.on("end",()=>{
      const assets = JSON.parse(d || "[]");
      if (assets.some(a => a.preserveBatch)) {
        console.log("[]");
        return;
      }
      console.log(JSON.stringify(assets.map(a => a.root)));
    });
  },
  'pending-names': () => {
    let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>console.log(JSON.stringify(JSON.parse(d).map(a=>a.name))))
  },
  'pending-name-at': () => {
    let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>console.log(JSON.parse(d)[Number(argv[1])].name))
  },
  'pending-subgraph-at': () => {
    let d='';process.stdin.on('data',c=>d+=c);process.stdin.on('end',()=>console.log(JSON.parse(d)[Number(argv[1])].subGraphName || ''))
  },
  'publish-body': () => {
    const cg = argv[1];
    const clearAfter = argv[2] === 'true';
    const extra = argv[3] ? JSON.parse('{' + argv[3] + '}') : {};
    const pendingSubGraphName = argv[4] || '';
    const { subGraphName, ...publishOptions } = extra;
    const resolvedSubGraphName = subGraphName || pendingSubGraphName;
    console.log(JSON.stringify({
      contextGraphId: cg,
      ...(resolvedSubGraphName ? { subGraphName: resolvedSubGraphName } : {}),
      options: {
        clearAfter,
        ...publishOptions,
      },
    }));
  },
  'append-response': () => {
    const arr = JSON.parse(argv[1]);
    arr.push(JSON.parse(argv[2]));
    console.log(JSON.stringify(arr));
  },
};
if (!Object.hasOwn(commands, command)) throw new Error(`Unknown devnet publish command: ${command}`);
commands[command]();
