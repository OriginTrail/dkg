# Deliberate mistakes in the check of a prepared copy (#4562), one at a time, each against the tests written for it.
# run.py PART PARTS, from the root of the repository.
import subprocess,os,re,sys
P='packages/agent/src/sync/responder/exact-asset-export-cache.ts'
src=open(P,encoding='utf8').read()
CONFIG=os.path.abspath('.github/mistakes/src.config.mjs')
T=['sync-exact-asset-export-while-writing','sync-exact-asset-export-cache','sync-prepared-content-export','exact-batch-stream-while-writing','exact-batch-stream-binding','sync-exact-export-admission','sync-indeterminate-exact-recovery']
KEY="JSON.stringify([meta.generation, body.generation, meta.stable, body.stable])"
LOOP="look <= CURRENT_CHECK_PAUSES_MS.length;"
WAIT="      if (look > 0) await pause(CURRENT_CHECK_PAUSES_MS[look - 1]!, request.signal);\n"
PAUSES="[10, 20, 40, 80, 160, 320, 640]"
ASK="if ((metadata.accessPolicy === 'absent' || start.key !== source.key) && (await checkGraphPublic()) !== true) throw changed();"
END="      if (!writtenSince(request, start)) return;\n    }\n    throw changed();\n"
STRICT="      await readProfile(request, metadata.identity);\n      if (writtenSince(request, source)) throw changed();\n      return;\n"
LOOK="throw changed();\n      await readProfile(request, metadata.identity);\n      if (!writtenSince(request, start)) return;\n"
M=[
 ('one look only',LOOP,"look <= 0;"),
 ('one look less',LOOP,LOOP.replace('<=','<')),
 ('one pause more',PAUSES,"[10, 20, 40, 80, 160, 320, 640, 1280]"),
 ('five looks without a pause',PAUSES,"[0, 0, 0, 0]"),
 ('no pauses',WAIT,""),
 ('all pauses are short',PAUSES,"[10, 10, 10, 10, 10, 10, 10]"),
 ('the pause does not end when the request does',WAIT,WAIT.replace(', request.signal','')),
 ('is content with the first look',END,"      return;\n    }\n    throw changed();\n"),
 ('passes after the last look',END,"      if (!writtenSince(request, start)) return;\n    }\n"),
 ('strict rule does not compare the counters',STRICT,"      await readProfile(request, metadata.identity);\n      return;\n"),
 ('strict rule does not read the metadata',STRICT,"      if (writtenSince(request, source)) throw changed();\n      return;\n"),
 ('strict rule does not compare the metadata',STRICT,STRICT.replace('request, metadata.identity','request')),
 ('compares with the preparation',"const start = sourceRevision(request.graph, source.metaGraph);","const start = source;"),
 ('does not ask about the graph',ASK,"void checkGraphPublic;"),
 ('asks at the first look only',ASK,ASK.replace('if (','if (look === 0 && ',1)),
 ('always asks',ASK,"if ((await checkGraphPublic()) !== true) throw changed();"),
 ('no question for an asset without settings',ASK,"if (start.key !== source.key && (await checkGraphPublic()) !== true) throw changed();"),
 ('no question after a write',ASK,"if (metadata.accessPolicy === 'absent' && (await checkGraphPublic()) !== true) throw changed();"),
 ('an unclear answer is a yes',ASK,ASK.replace('!== true','=== false')),
 ('does not compare the metadata',LOOK,LOOK.replace('request, metadata.identity','request')),
 ('does not read the metadata',LOOK,LOOK.replace("      await readProfile(request, metadata.identity);\n","")),
 ('a changed identity passes',"    if (expectedIdentity !== undefined && metadata.identity !== expectedIdentity) throw changed();\n",""),
 ('kept copies hang on the counters','encodedRevision: checkGraphPublic ? null : revision.key','encodedRevision: revision.key'),
 ('kept copies never hang on the counters','encodedRevision: checkGraphPublic ? null : revision.key','encodedRevision: null'),
 ('forgets whom to ask','return { ...revision, checkGraphPublic, encoded','return { ...revision, checkGraphPublic: undefined, encoded'),
 ('a copy made during a write is kept','publish: reusable ? () => {','publish: key ? () => {'),
 ('a kept copy is given out during a write','const hit = reusable ? encodedCache.get(key) : undefined;','const hit = encodedCache.get(key);'),
 ('a copy from disk is given out during a write','if (!hit && reusable && params.preparedContentCache) {','if (!hit && params.preparedContentCache) {'),
 ('forgets that the asset has no own settings','return { identity, accessPolicy: metadata.accessPolicy, envelope',"return { identity, accessPolicy: 'public', envelope"),
 ('no check after the export','        await assertSourceCurrent(request, metadata, source);\n        observeStage','        observeStage'),
 ('counter of the metadata not in the key',KEY,'JSON.stringify([body.generation, meta.stable, body.stable])'),
 ('counter of the content not in the key',KEY,'JSON.stringify([meta.generation, meta.stable, body.stable])'),
 ('unfinished writes not in the key',KEY,'JSON.stringify([meta.generation, body.generation])'),
 ('unfinished metadata writes are reused','reusable: meta.stable && body.stable };','reusable: body.stable };'),
 ('unfinished content writes are reused','reusable: meta.stable && body.stable };','reusable: meta.stable };'),
 ('useless rows are kept','if (reusable && revision !== null && !writtenSince(request, source)) {','if (reusable && revision !== null) {'),
 ('row lease without check','        await assertSourceCurrent(request, metadata, source);\n      },','        void metadata;\n      },'),
 ('kept copy without check','            assertCurrent: () => assertSourceCurrent(request, metadata, source),\n            release: () => response','            assertCurrent: async () => {},\n            release: () => response'),
 ('copy from disk without check','              assertCurrent: () => assertSourceCurrent(request, metadata, source),\n              release: () => { budget','              assertCurrent: async () => {},\n              release: () => { budget'),
 ('no look after the disk','            if (writtenSince(request, source)) await assertSourceCurrent(request, metadata, source);\n',''),
 ('ends after the disk','if (writtenSince(request, source)) await assertSourceCurrent(request, metadata, source);','if (writtenSince(request, source)) throw changed();'),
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
    open(P,'w',encoding='utf8').write(src.replace(a,b)); f=run()
    print(('noticed ' if f else 'MISSED  ')+n,f,flush=True)
    if not f: missed.append(n)
open(P,'w',encoding='utf8').write(src)
print('RESULT part',part,'missed',missed)
sys.exit(1 if control else 0)
