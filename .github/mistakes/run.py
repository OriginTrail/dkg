# Deliberate mistakes in the check of a prepared copy (#4562), one at a time, each against the tests written for it.
# run.py PART PARTS, from the root of the repository.
import subprocess,os,re,sys
FILES=['packages/agent/src/sync/responder/exact-asset-export-cache.ts','packages/agent/src/sync/responder/encoded-response-lease.ts','packages/agent/src/sync/responder/bulk-graph-stream.ts']
SEP='\n/* next file */\n'
src=SEP.join(open(f,encoding='utf8').read() for f in FILES)
def put(text):
    for f,part in zip(FILES,text.split(SEP)): open(f,'w',encoding='utf8').write(part)
CONFIG=os.path.abspath('.github/mistakes/src.config.mjs')
T=['sync-exact-asset-export-while-writing','encoded-response-lease','sync-exact-asset-export-cache','sync-prepared-content-export','exact-batch-stream-while-writing','exact-batch-stream-binding','sync-exact-export-admission','sync-indeterminate-exact-recovery','bulk-graph-boundaries']
KEY="JSON.stringify([meta.generation, body.generation, meta.stable, body.stable])"
LOOP="look <= CURRENT_CHECK_PAUSES_MS.length;"
WAIT="          if (look > 0) await pause(CURRENT_CHECK_PAUSES_MS[look - 1]!, request.signal);\n"
PAUSES="[10, 20, 40, 80, 160, 320, 640]"
ASK="if ((metadata.accessPolicy === 'absent' || start !== found.key) && (await checkGraphPublic()) !== true) throw changed();"
END="          if (now().key === start) return;\n        }\n        throw changed();\n"
STRICT="          await readProfile(request, metadata.identity);\n          if (written()) throw changed();\n          return;\n"
LOOK="throw changed();\n          await readProfile(request, metadata.identity);\n          if (now().key === start) return;\n"
M=[
 ('one look only',LOOP,"look <= 0;"),
 ('one look less',LOOP,LOOP.replace('<=','<')),
 ('one pause more',PAUSES,"[10, 20, 40, 80, 160, 320, 640, 1280]"),
 ('five looks without a pause',PAUSES,"[0, 0, 0, 0]"),
 ('no pauses',WAIT,""),
 ('all pauses are short',PAUSES,"[10, 10, 10, 10, 10, 10, 10]"),
 ('the pause does not end when the request does',WAIT,WAIT.replace(', request.signal','')),
 ('is content with the first look',END,"          return;\n        }\n        throw changed();\n"),
 ('passes after the last look',END,"          if (now().key === start) return;\n        }\n"),
 ('strict rule does not compare the counters',STRICT,"          await readProfile(request, metadata.identity);\n          return;\n"),
 ('strict rule does not read the metadata',STRICT,"          if (written()) throw changed();\n          return;\n"),
 ('strict rule does not compare the metadata',STRICT,STRICT.replace('request, metadata.identity','request')),
 ('compares with the preparation',"const start = now().key;","const start = found.key;"),
 ('does not ask about the graph',ASK,"void checkGraphPublic;"),
 ('asks at the first look only',ASK,ASK.replace('if (','if (look === 0 && ',1)),
 ('always asks',ASK,"if ((await checkGraphPublic()) !== true) throw changed();"),
 ('no question for an asset without settings',ASK,"if (start !== found.key && (await checkGraphPublic()) !== true) throw changed();"),
 ('no question after a write',ASK,"if (metadata.accessPolicy === 'absent' && (await checkGraphPublic()) !== true) throw changed();"),
 ('an unclear answer is a yes',ASK,ASK.replace('!== true','=== false')),
 ('does not compare the metadata',LOOK,LOOK.replace('request, metadata.identity','request')),
 ('does not read the metadata',LOOK,LOOK.replace("          await readProfile(request, metadata.identity);\n","")),
 ('a changed identity passes',"    if (expectedIdentity !== undefined && metadata.identity !== expectedIdentity) throw changed();\n",""),
 ('kept copies hang on the counters','encodedRevision: checkGraphPublic ? null : found.key','encodedRevision: found.key'),
 ('kept copies never hang on the counters','encodedRevision: checkGraphPublic ? null : found.key','encodedRevision: null'),
 ('forgets whom to ask','const { checkGraphPublic } = request;\n','const checkGraphPublic = undefined as ExactAssetExportRequest["checkGraphPublic"];\n'),
 ('keeps a copy although a write went on at the beginning','tryPublish: source.reusable ? () => {','tryPublish: key ? () => {'),
 ('keeps a copy although a write goes on now',"            if (source.writing()) return 'later';\n",''),
 ('never sees a write that goes on','writing: () => !now().reusable,','writing: () => false,'),
 ('always sees a write','writing: () => !now().reusable,','writing: () => true,'),
 ('a copy that has to wait is not kept later',"if (attempt === 'later') return;\n          publication = attempt;","publication = attempt === 'later' ? {} : attempt;"),
 ('asks to keep the copy at every check','        if (!publication) {\n','        {\n'),
 ('no check after a copy is saved','await publication.pending; await validate(); }','await publication.pending; }'),
 ('does not wait for the saved copy','if (publication.pending) { await publication.pending; await validate(); }',''),
 ('a failed save is no failure','catch (error) { attempt = { pending: Promise.reject(error) }; }','catch { attempt = {}; }'),
 ('a copy from disk is kept during a write','if (!source.writing()) retainEncoded(key, body, prepared','retainEncoded(key, body, prepared'),
 ('a copy from disk is never kept','if (!source.writing()) retainEncoded(key, body, prepared','if (false as boolean) retainEncoded(key, body, prepared'),
 ('a kept copy is given out during a write','const hit = source.reusable ? encodedCache.get(key) : undefined;','const hit = encodedCache.get(key);'),
 ('a copy from disk is given out during a write','if (!hit && source.reusable && params.preparedContentCache) {','if (!hit && params.preparedContentCache) {'),
 ('forgets that the asset has no own settings','return { identity, accessPolicy: metadata.accessPolicy, envelope',"return { identity, accessPolicy: 'public', envelope"),
 ('no check after the export','        await source.assertCurrent();\n        observeStage','        observeStage'),
 ('the export begins to count after the disk','const source = known?.source ?? captureSource(request, metadata);','const source = captureSource(request, metadata);'),
 ('kept rows are found whatever was written','? { revision, unchanged','? { revision: "any", unchanged'),
 ('kept rows go by the counters of the beginning','const { key: revision, reusable } = now();','const { key: revision, reusable } = found;'),
 ('rows are kept and used during a write','return reusable && revision !== null ? {','return revision !== null ? {'),
 ('counter of the metadata not in the key',KEY,'JSON.stringify([body.generation, meta.stable, body.stable])'),
 ('counter of the content not in the key',KEY,'JSON.stringify([meta.generation, meta.stable, body.stable])'),
 ('unfinished writes not in the key',KEY,'JSON.stringify([meta.generation, body.generation])'),
 ('unfinished metadata writes are reused','reusable: meta.stable && body.stable };','reusable: body.stable };'),
 ('unfinished content writes are reused','reusable: meta.stable && body.stable };','reusable: meta.stable };'),
 ('useless rows are kept','if (snapshot?.unchanged()) {','if (snapshot) {'),
 ('rows are never kept','if (snapshot?.unchanged()) {','if (snapshot === undefined) {'),
 ('the bulk sender has nobody to ask','signal, checkGraphPublic: () => options.isPublicContextGraph(request.contextGraphId, signal),','signal,'),
 ('the bulk sender takes every graph for public','checkGraphPublic: () => options.isPublicContextGraph(request.contextGraphId, signal),','checkGraphPublic: async () => true,'),
 ('row lease without check','        await source.assertCurrent();\n      },','        void source;\n      },'),
 ('kept copy without check','            assertCurrent: source.assertCurrent,\n            release: () => response','            assertCurrent: async () => {},\n            release: () => response'),
 ('copy from disk without check','              assertCurrent: source.assertCurrent,\n              release: () => { budget','              assertCurrent: async () => {},\n              release: () => { budget'),
 ('no look after the disk','            if (source.written()) await source.assertCurrent();\n',''),
 ('ends after the disk','if (source.written()) await source.assertCurrent();','if (source.written()) throw changed();'),
 ('metadata too large is a refusal',"      if (error instanceof StoreResponseTooLargeError) {\n        if (expectedIdentity !== undefined) throw changed();\n","      if (error instanceof StoreResponseTooLargeError) {\n"),
 ('too many rows are a refusal',"    if (result.type !== 'bindings' || result.bindings.length > METADATA_MAX_ROWS) {\n      if (expectedIdentity !== undefined) throw changed();\n","    if (result.type !== 'bindings' || result.bindings.length > METADATA_MAX_ROWS) {\n"),
 ('broken rows are invalid',"    if (!metadata) {\n      if (expectedIdentity !== undefined) throw changed();\n      throw invalid();","    if (!metadata) {\n      throw invalid();"),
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
control=run(False); print('control',control,flush=True)
for k,(n,a,b) in enumerate(M):
    if k%parts!=part: continue
    put(src.replace(a,b)); f=run()
    print(('noticed ' if f else 'MISSED  ')+n,f,flush=True)
    if not f: missed.append(n)
put(src)
print('RESULT part',part,'missed',missed)
sys.exit(1 if control else 0)
