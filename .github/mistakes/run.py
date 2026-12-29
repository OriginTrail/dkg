import subprocess,os,re,sys
STREAM,WINDOW='packages/agent/src/sync/requester/exact-batch-stream.ts','packages/agent/src/sync/exact-batch-stream-contract.ts'
PAGE,SEND='packages/agent/src/sync/requester/page-fetch.ts','packages/agent/src/p2p/sync-transport.ts'
LIFE='packages/agent/src/dkg-agent-lifecycle.ts'
FILES=[STREAM,WINDOW,PAGE,SEND,LIFE]
src={f:open(f,encoding='utf8').read() for f in FILES}
def put(f,text): open(f,'w',encoding='utf8').write(text)
CONFIG=os.path.abspath('.github/mistakes/src.config.mjs')
BATCH=['exact-batch-stream-retry.test.ts','exact-batch-stream-contract.test.ts','exact-batch-stream-binding.test.ts','exact-batch-stream-duplex.test.ts','exact-batch-stream-pipeline.test.ts','exact-batch-stream-loopback.test.ts']
PAGES=['sync-exact-plan-session.test.ts','sync-fresh-per-attempt.test.ts','sync-transport-compatibility.test.ts','sync-exact-restart-after-write.test.ts']
PEERS=['sync-policy.test.ts','durable-recovery-admission-backoff.test.ts','cg-resolve-refresh.test.ts','sync-peer-graph-holds.test.ts']
T=BATCH+PAGES+PEERS
OF={STREAM:BATCH,WINDOW:BATCH[1:]+BATCH[:1],PAGE:PAGES,SEND:PAGES,LIFE:PEERS}
READ="      try { incoming = await session.next(); } catch (cause) { endStream(new ExactBatchStreamFailure(cause)); }\n"
EARLY="      if (!incoming) { endStream(new ExactBatchStreamFailure(new Error('Exact batch ended without explicit completion'))); return; }\n"
REFUSED="      if (incoming.kind === K.REFUSE) { endStream(new ExactBatchRefusalError(window.refusal!, window.startedCount, window.atAssetBoundary)); return; }\n"
ACK="      try { await session.send(acknowledged); acknowledgedAssets += 1; } catch (cause) { endStream(new ExactBatchStreamFailure(cause)); }\n"
LEFT="        if (stream.end) throw stream.end;\n        await new Promise"
FINAL="      failsAgain: (error) => requestOffset > 0 && isSyncResponderSessionInvalidError(error),\n"
OWN="    return peerId === this.peerId ? undefined : peerId;\n"
M=[
 (WINDOW,'nothing is handed out after a refusal',"    if (this.closed) return undefined;\n","    if (this.closed || this.refusalCode) return undefined;\n"),
 (WINDOW,'nothing can be stored after a refusal',"if (this.closed || this.activeCommit || !slot","if (this.closed || this.refusalCode || this.activeCommit || !slot"),
 (WINDOW,'what was stored during a refusal counts as failed',"      if (this.closed) throw new Error('Exact batch closed during physical commit');","      if (this.closed || this.refusalCode) throw new Error('Exact batch closed during physical commit');"),
 (WINDOW,'an unfinished asset is handed out',"if (!slot?.ended || slot.delivered","if (!slot || slot.delivered"),
 (STREAM,'a refusal ends the exchange at once',REFUSED,REFUSED.replace('{ endStream(','throw ').replace('); return; }',';')),
 (STREAM,'a failed read ends it at once',READ,READ.replace('endStream(','throw ').replace('(cause)); }','(cause); }')),
 (STREAM,'an early end ends it at once',EARLY,EARLY.replace('{ endStream(','throw ').replace('); return; }',';')),
 (STREAM,'an acknowledgement that fails ends it at once',ACK,ACK.replace('endStream(','throw ').replace('(cause)); }','(cause); }')),
 (STREAM,'acknowledges after the end',"      if (stream.end) continue; // Nobody waits for the acknowledgement any more.\n",""),
 (STREAM,'waits for ever after the end',LEFT,"        await new Promise"),
 (STREAM,'the end wakes nobody',"stream.end ??= reason; notify(); };","stream.end ??= reason; };"),
 (STREAM,'the last reason counts, not the first',"stream.end ??= reason;","stream.end = reason;"),
 (STREAM,'an end after the last asset is another failure',"    if (stream.end) throw stream.end;\n    if (!batchEnded","    if (!batchEnded"),
 (STREAM,'a failure after the refusal hides it',"const failure = stream.end ?? thrown;","const failure = thrown;"),
 (STREAM,'a new asset wakes nobody',"notify(); return; }\n      notify();\n","notify(); return; }\n"),
 (STREAM,'goes on storing when the fetch is cancelled',"      signal.throwIfAborted();\n      const asset = window.takeReady();","      const asset = window.takeReady();"),
 (STREAM,'reads on after the end',"      if (stopped || stream.end) return;\n","      if (stopped) return;\n"),
 (PAGE,'asks again for a later page',FINAL,""),
 (PAGE,'does not ask again for the first page',FINAL,FINAL.replace('requestOffset > 0 && ','')),
 (PAGE,'does not ask again for a later page after any failure',FINAL,FINAL.replace(' && isSyncResponderSessionInvalidError(error)','')),
 (SEND,'a final failure is repeated',"        && params.failsAgain?.(error) !== true\n",""),
 (SEND,'nothing is repeated without the question',"params.failsAgain?.(error) !== true","params.failsAgain?.(error) === false"),
 (LIFE,'prefers itself',OWN,"    return peerId;\n"),
 (LIFE,'prefers nobody',OWN,"    return undefined;\n"),
 (LIFE,'prefers only itself',OWN,OWN.replace('===','!==')),
]
def run(tests,stop=True,names_kept=2):
    bad=[]
    for t in tests:
        try:
            r=subprocess.run(['npx','--no-install','vitest','run','--config',CONFIG,f'test/{t}'],cwd='packages/agent',capture_output=True,text=True,stdin=subprocess.DEVNULL,timeout=300,env={**os.environ,'NO_COLOR':'1','CI':'1'})
            o=r.stdout+r.stderr; failed=r.returncode!=0
        except subprocess.TimeoutExpired: o='took more than 300 seconds'; failed=True
        names=re.findall(r'× (.{0,150})',o)
        why=[re.sub(r'\s+',' ',x)[:170] for x in re.findall(r'(?:AssertionError|Error): (.{0,180})',o)][:3]
        if failed or names or not re.search(r'Tests .*passed',o): bad.append((t[:40],names[:names_kept] or 'NO RESULT '+o[-300:].replace('\n',' '),why))
        if bad and stop: break
    return bad
for f,n,a,b in M: assert src[f].count(a)==1 and a!=b,(src[f].count(a),n)
part,parts=int(sys.argv[1]),int(sys.argv[2]); missed=[]
control=run(T,False,8); print('control',control,flush=True)
if control: sys.exit(1)
if part==0:
    # The code before the corrections, with the new tests.
    for f in FILES:
        subprocess.run(['git','show',f'{os.environ["QA_BEFORE"]}:{f}'],stdout=open(f,'w'),check=True)
    print('noticed  the code before',run(T,False,12),flush=True)
    for f in FILES: put(f,src[f])
for k,(f,n,a,b) in enumerate(M):
    if k%parts!=part: continue
    put(f,src[f].replace(a,b)); r=run(OF[f])
    print(('noticed ' if r else 'MISSED  ')+n,r,flush=True)
    if not r: missed.append(n)
    put(f,src[f])
print('RESULT part',part,'missed',missed)
