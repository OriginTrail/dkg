# Deliberate mistakes in the check of a prepared copy (#4562), one at a time, each against the tests written for it.
# run.py PART PARTS, from the root of the repository.
import subprocess,os,re,sys
R='packages/agent/src/sync/responder/'
FILES=[R+f for f in ('exact-asset-export-cache.ts','exact-export-source.ts','encoded-response-lease.ts','bulk-graph-stream.ts','abortable-pause.ts','exact-batch-stream.ts')]
SEP='\n/* next file */\n'
src=SEP.join(open(f,encoding='utf8').read() for f in FILES)
def put(text):
    for f,part in zip(FILES,text.split(SEP)): open(f,'w',encoding='utf8').write(part)
CONFIG=os.path.abspath('.github/mistakes/src.config.mjs')
T=['sync-exact-asset-export-while-writing','encoded-response-lease','sync-exact-asset-export-cache','sync-prepared-content-export','exact-batch-stream-while-writing','exact-batch-stream-binding','sync-exact-export-admission','sync-indeterminate-exact-recovery','bulk-graph-boundaries','sync-responder-name-owner']
KEY="JSON.stringify([meta.generation, body.generation, meta.stable, body.stable])"
LOOP="look <= CURRENT_CHECK_PAUSES_MS.length;"
WAIT="      if (look > 0) await pause(CURRENT_CHECK_PAUSES_MS[look - 1]!, asset.signal);\n"
PAUSES="[10, 20, 40, 80, 160, 320, 640]"
COND="if (asset.onlyGraphSaysPublic || overtaken || start.key !== found.key || writing) {"
ASK="if ((await checkGraphPublic()) !== true) throw changed();"
AGAIN="        if (writing) await checkMetadata();\n"
PRE="      // A write can show in the store before it is reported as finished, and no counter moves then.\n      const writing = !start.reusable;\n"
END="      if (now().key === start.key) return;\n    }\n    throw changed();\n"
STRICT="      await checkMetadata();\n      if (written()) throw changed();\n      return;\n"
READ="      await checkMetadata();\n"
BLOCK="      "+COND+"\n        "+ASK+"\n"+AGAIN+"      }\n"
DISK="      if (overtaken || written()) await assertCurrent();\n      return mayShare();\n"
HIT="const hit = source.reusable && encodedCache.has(key) && await source.admitsKeptCopy() ? encodedCache.get(key) : undefined;"
BEFORE="      const metaBefore = revisions?.getWriteRevision(contextGraphMetaGraphUri(scope.contextGraphId));\n"
FIRST="      const metadata = await readFirstMetadata(scope);\n"
M=[
 ('one look only',LOOP,"look <= 0;"),
 ('one look less',LOOP,LOOP.replace('<=','<')),
 ('one pause more',PAUSES,"[10, 20, 40, 80, 160, 320, 640, 1280]"),
 ('five looks without a pause',PAUSES,"[0, 0, 0, 0]"),
 ('no pauses',WAIT,""),
 ('all pauses are short',PAUSES,"[10, 10, 10, 10, 10, 10, 10]"),
 ('a pause does not hear that the request was cancelled','await delay(ms, undefined, { signal });','await delay(ms);'),
 ('a cancelled pause ends with another reason','catch (error) { signal?.throwIfAborted(); throw error; }\n}\n','catch (error) { throw error; }\n}\n'),
 ('the pause does not end when the request does',WAIT,WAIT.replace(', asset.signal','')),
 ('is content with the first look',END,"      return;\n    }\n    throw changed();\n"),
 ('passes after the last look',END,"      if (now().key === start.key) return;\n    }\n"),
 ('strict rule does not compare the counters',STRICT,"      await checkMetadata();\n      return;\n"),
 ('strict rule does not read the metadata',STRICT,"      if (written()) throw changed();\n      return;\n"),
 ('the check does not compare the metadata','        await readSameProfile(request, metadata.identity);\n        // Another','        await readProfile(request);\n        // Another'),
 ('asks about the graph first',READ+PRE+BLOCK,PRE+BLOCK+READ),
 ('does not see that the request was cancelled','      asset.signal?.throwIfAborted();\n      if (now().key === start.key) return;','      if (now().key === start.key) return;'),
 ('compares with the preparation',"const start = now();","const start = found;"),
 ('no second read while a write goes on',AGAIN,''),
 ('always reads twice',AGAIN,AGAIN.replace('if (writing) ','')),
 ('does not ask about the graph',ASK,"void checkGraphPublic;"),
 ('asks at the first look only',COND,'if (look === 0 && (asset.onlyGraphSaysPublic || overtaken || start.key !== found.key || writing)) {'),
 ('always asks',COND,"{"),
 ('no question for an asset without settings',COND,"if (overtaken || start.key !== found.key || writing) {"),
 ('no question after a write',COND,"if (asset.onlyGraphSaysPublic || overtaken || writing) {"),
 ('no question while a write goes on',COND,"if (asset.onlyGraphSaysPublic || overtaken || start.key !== found.key) {"),
 ('an unclear answer is a yes',ASK,ASK.replace('!== true','=== false')),
 ('does not read the metadata',READ+PRE,PRE),
 ('a changed identity passes',"if (typeof profile === 'string' || profile.identity !== identity) throw changed();","if (typeof profile === 'string') throw changed();"),
 ('metadata that cannot be used passes',"if (typeof profile === 'string' || profile.identity !== identity) throw changed();","if (typeof profile !== 'string' && profile.identity !== identity) throw changed();"),
 ('a version of its own is not compared',"expected?.expectedIdentity === undefined\n      ? await readProfile(request) : await readSameProfile(request, expected.expectedIdentity);","await readProfile(request);"),
 ('kept copies hang on the counters','encodedRevision: checkGraphPublic ? null : found.key','encodedRevision: found.key'),
 ('kept copies never hang on the counters','encodedRevision: checkGraphPublic ? null : found.key','encodedRevision: null'),
 ('forgets whom to ask','const { checkGraphPublic, checkMetadata, changed } = asset;','const { checkMetadata, changed } = asset; const checkGraphPublic = undefined as undefined | (() => Promise<boolean>);'),
 ('the cache does not say whom to ask','checkGraphPublic: request.checkGraphPublic, signal','signal'),
 ('forgets that the asset has no own settings',"onlyGraphSaysPublic: metadata.accessPolicy === 'absent'","onlyGraphSaysPublic: false"),
 ('takes settings of its own for missing',"onlyGraphSaysPublic: metadata.accessPolicy === 'absent'","onlyGraphSaysPublic: true"),
 ('keeps a copy although a write went on at the beginning','const mayShare = (at = now()) => found.reusable && at.reusable;','const mayShare = (at = now()) => at.reusable;'),
 ('keeps a copy although a write goes on now','const mayShare = (at = now()) => found.reusable && at.reusable;','const mayShare = (_at = now()) => found.reusable;'),
 ('never keeps a copy','mayPublish: () => source.canRetainNow(),','mayPublish: () => false,'),
 ('a copy that has to wait is not kept later','          if (ownership.mayPublish?.() === false) return;\n          publicationStarted = true;','          publicationStarted = true;\n          if (ownership.mayPublish?.() === false) return;'),
 ('counts the wrong metadata','revisions.getWriteRevision(asset.metaGraph)','revisions.getWriteRevision(`${asset.metaGraph}/other`)'),
 ('counts the wrong content','revisions.getWriteRevision(asset.graph)','revisions.getWriteRevision(`${asset.graph}/other`)'),
 ('asks to keep the copy at every check','          publicationStarted = true;\n',''),
 ('no check after a copy is saved','await publication; await validate(); }','await publication; }'),
 ('does not wait for the saved copy','if (publication) { await publication; await validate(); }',''),
 ('nobody hears of a save that goes on','return params.preparedContentCache?.put(diskKey, { body: body.slice(), plainBytes });','void params.preparedContentCache?.put(diskKey, { body: body.slice(), plainBytes });'),
 ('a failed save is no failure','catch (error) { publication = Promise.reject(error); }','catch { publication = undefined; }'),
 ('a copy from disk goes out during a write',DISK,DISK.replace('mayShare()','true')),
 ('a copy from disk never goes out',DISK,DISK.replace('mayShare()','false')),
 ('no look after the disk',DISK,"      return mayShare();\n"),
 ('ends after the disk',DISK,DISK.replace('await assertCurrent()','throw changed()')),
 ('a copy from disk is not kept in memory','            retainEncoded(key, body, prepared.plainBytes, metadata.identity);\n',''),
 ('a kept copy is given out during a write',HIT,'const hit = encodedCache.get(key);'),
 ('a kept copy goes out of memory unchecked',HIT,'const hit = source.reusable ? encodedCache.get(key) : undefined;'),
 ('a kept copy is looked up before its check',HIT,'const kept = source.reusable ? encodedCache.get(key) : undefined; const hit = kept && await source.admitsKeptCopy() ? kept : undefined;'),
 ('a write during the first look does not count for a kept copy',DISK,DISK.replace('overtaken || written()','written()')),
 ('only a write during the first look counts for a kept copy',DISK,DISK.replace('overtaken || written()','overtaken')),
 ('a write during the first look does not ask about the graph',COND,COND.replace('overtaken || ','')),
 ('the counter is taken after the first look',BEFORE+FIRST,FIRST+BEFORE),
 ('a kept copy is always looked at once more',DISK,DISK.replace('if (overtaken || written()) ','')),
 ('the disk is asked during a write','if (!hit && source.reusable && params.preparedContentCache) {','if (!hit && params.preparedContentCache) {'),
 ('no check after the export','        await source.assertCurrent();\n        observeStage','        observeStage'),
 ('the export begins to count after the disk','const rows = await acquireRows(request, metadata, source);','const rows = await acquireRows(request, metadata, captureSource(request, metadata));'),
 ('kept rows are found whatever was written','? { revision, unchanged','? { revision: "any", unchanged'),
 ('kept rows go by the counters of the beginning','const at = now(), revision = at.key;','const at = now(), revision = found.key;'),
 ('rows are kept and used during a write','return mayShare(at) && revision !== null ? {','return revision !== null ? {'),
 ('rows are used by a request that began during a write','return mayShare(at) && revision !== null ? {','return at.reusable && revision !== null ? {'),
 ('a copy from disk is used by a request that began during a write',DISK,DISK.replace('mayShare()','now().reusable')),
 ('a copy is kept during a write','          mayPublish: () => source.canRetainNow(),\n',''),
 ('useless rows are kept','if (snapshot?.unchanged()) {','if (snapshot) {'),
 ('rows are never kept','if (snapshot?.unchanged()) {','if (snapshot === undefined) {'),
 ('counter of the metadata not in the key',KEY,'JSON.stringify([body.generation, meta.stable, body.stable])'),
 ('counter of the content not in the key',KEY,'JSON.stringify([meta.generation, meta.stable, body.stable])'),
 ('unfinished writes not in the key',KEY,'JSON.stringify([meta.generation, body.generation])'),
 ('unfinished metadata writes are reused','reusable: meta.stable && body.stable };','reusable: body.stable };'),
 ('unfinished content writes are reused','reusable: meta.stable && body.stable };','reusable: meta.stable };'),
 ('row lease without check','        await source.assertCurrent();\n      },','        void source;\n      },'),
 ('kept copy without check','            assertCurrent: source.assertCurrent,\n            release: () => response','            assertCurrent: async () => {},\n            release: () => response'),
 ('copy from disk without check','              assertCurrent: source.assertCurrent,\n              release: () => { budget','              assertCurrent: async () => {},\n              release: () => { budget'),
 ('the bulk sender has nobody to ask','signal, checkGraphPublic: () => options.isPublicContextGraph(request.contextGraphId, signal),','signal,'),
 ('the bulk sender takes every graph for public','checkGraphPublic: () => options.isPublicContextGraph(request.contextGraphId, signal),','checkGraphPublic: async () => true,'),
 ('metadata too large fails as it is',"      if (error instanceof StoreResponseTooLargeError) return 'metadata-profile';\n",""),
 ('too many rows pass',"if (result.type !== 'bindings' || result.bindings.length > METADATA_MAX_ROWS) return","if (result.type !== 'bindings') return"),
 ('broken rows are too large',"ual: request.assetUal }) ?? 'invalid';","ual: request.assetUal }) ?? 'metadata-profile';"),
 ('a batch does not ask whether the graph is served',"const requireServing = () => { if (options.servingWithheld?.(request.contextGraphId)) refuse('serving', 'BUSY'); };","const requireServing = () => {};"),
 ('a batch does not ask again before an asset',"          }\n          requireServing();\n","          }\n"),
 ('a batch asks only before an asset that waited',"            session.signal.throwIfAborted();\n          }\n          requireServing();\n","            session.signal.throwIfAborted();\n            requireServing();\n          }\n"),
 ('a batch does not ask again before the end of an asset',"          session.signal.throwIfAborted();\n          requireServing();\n","          session.signal.throwIfAborted();\n"),
 ('a batch does not check a copy that waited',"            await prepared.assertCurrent();\n            session.signal.throwIfAborted();\n          }","            session.signal.throwIfAborted();\n          }"),
 ('a batch does not check a copy at its end',"          await prepared.assertCurrent();\n          session.signal.throwIfAborted();\n          requireServing();","          session.signal.throwIfAborted();\n          requireServing();"),
 ('bulk does not ask again before an asset',"disclosure.\n        await requireCurrent(lease);","disclosure.\n        await lease.assertCurrent();"),
 ('bulk does not check a copy before it sends it',"disclosure.\n        await requireCurrent(lease);","disclosure.\n        if (options.servingWithheld?.(request.contextGraphId)) throw new Error('Bulk graph public authority changed');"),
 ('bulk does not check a copy at its end',"        await requireCurrent(lease);\n        await session.send({ kind: K.ASSET_END,","        if (options.servingWithheld?.(request.contextGraphId)) throw new Error('Bulk graph public authority changed');\n        await session.send({ kind: K.ASSET_END,"),
 ('bulk does not ask again before the end of an asset',"        await requireCurrent(lease);\n        await session.send({ kind: K.ASSET_END,","        await lease.assertCurrent();\n        await session.send({ kind: K.ASSET_END,"),
 # With 10.2.8: an asset whose graph another kept context graph owns.
 ('owner: a later check does not ask whose graph it is',"        if (!ownsStoredGraph(request.contextGraphId, request.graph, params.keepsContextGraphId)) throw changed();\n",""),
 ('owner: the first look does not ask whose graph it is',"    if (!ownsStoredGraph(request.contextGraphId, parsed.envelope.assertionGraph, params.keepsContextGraphId)) {\n      throw expected === undefined ? new ExactBatchAssetMissingError() : changed();\n    }\n",""),
 ('owner: an asset of another graph is called changed',"throw expected === undefined ? new ExactBatchAssetMissingError() : changed();","throw changed();"),
]

def run(stop=True):
    bad=[]
    for t in T:
        try:
            r=subprocess.run(['npx','--no-install','vitest','run','--config',CONFIG,f'test/{t}.test.ts'],cwd='packages/agent',capture_output=True,text=True,stdin=subprocess.DEVNULL,timeout=400,env=dict(os.environ,NO_COLOR='1'))
            o=r.stdout+r.stderr
        except subprocess.TimeoutExpired: o='took more than 400 seconds'
        names=re.findall(r'× (.{0,80})',o)
        if names or not re.search(r'Tests .*passed',o): bad.append((t,names[:2] or 'NO RESULT '+o[-200:].replace('\n',' ')))
        if bad and stop: break
    return bad
for n,a,b in M: assert src.count(a)==1 and a!=b,(src.count(a),n)
part,parts=int(sys.argv[1]),int(sys.argv[2]); missed=[]
M=[m for m in M if re.search(os.environ.get('ONLY','.'),m[0])]
control=run(False); print('control',control,flush=True)
for k,(n,a,b) in enumerate(M):
    if k%parts!=part: continue
    put(src.replace(a,b)); f=run()
    print(('noticed ' if f else 'MISSED  ')+n,f,flush=True)
    if not f: missed.append(n)
put(src)
print('RESULT part',part,'missed',missed)
sys.exit(1 if control else 0)
