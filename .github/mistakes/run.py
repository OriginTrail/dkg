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
T=['sync-exact-asset-export-while-writing','exact-batch-stream-while-writing','sync-exact-asset-export-cache']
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
 ('kept rows are found after any write',"const key = JSON.stringify([request.graph, metadata.identity, snapshot?.revision ?? null]);","const key = JSON.stringify([request.graph, metadata.identity]);"),
 ('kept rows do not see a write to the metadata',KEY,"JSON.stringify([body.generation, meta.stable, body.stable])"),
]

def run(stop=True):
    bad=[]
    for t in T:
        try:
            r=subprocess.run(['npx','--no-install','vitest','run','--config',CONFIG,f'test/{t}.test.ts'],cwd='packages/agent',capture_output=True,text=True,stdin=subprocess.DEVNULL,timeout=400,env=dict(os.environ,NO_COLOR='1'))
            o=r.stdout+r.stderr
        except subprocess.TimeoutExpired: o='took more than 400 seconds'
        names=re.findall(r'× (.{0,170})',o)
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
