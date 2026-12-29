import subprocess,os,re,sys
STREAM,WINDOW='packages/agent/src/sync/requester/exact-batch-stream.ts','packages/agent/src/sync/exact-batch-stream-contract.ts'
PAGE,SEND='packages/agent/src/sync/requester/page-fetch.ts','packages/agent/src/p2p/sync-transport.ts'
LIFE='packages/agent/src/dkg-agent-lifecycle.ts'
DRIVER='packages/agent/src/sync/requester/exact-batch-stream-driver.ts'
SCAN='packages/agent/src/chain-reconciler.ts'
FILES=[STREAM,WINDOW,PAGE,SEND,LIFE,DRIVER,SCAN]
src={f:open(f,encoding='utf8').read() for f in FILES}
def put(f,text): open(f,'w',encoding='utf8').write(text)
CONFIG=os.path.abspath('.github/mistakes/src.config.mjs')
BATCH=['exact-batch-stream-retry.test.ts','exact-batch-stream-host-verdict.test.ts','exact-batch-stream-contract.test.ts','exact-batch-stream-binding.test.ts','exact-batch-stream-duplex.test.ts','exact-batch-stream-pipeline.test.ts','exact-batch-stream-loopback.test.ts']
PAGES=['sync-exact-plan-session.test.ts','sync-fresh-per-attempt.test.ts','sync-transport-compatibility.test.ts','sync-exact-restart-after-write.test.ts']
PEERS=['sync-policy.test.ts','durable-recovery-admission-backoff.test.ts','cg-resolve-refresh.test.ts','sync-peer-graph-holds.test.ts']
SCANS=['chain-reconciler-passed-over.test.ts','chain-reconciler.test.ts','reconcile-cursor.test.ts']
# Everything else about passes, only in the run without a mistake.
PASSES=sorted(t for t in os.listdir('packages/agent/test') if re.match(r'(vm-reconcile|vm-recovery|core-fills|regression-on-demand).*\.test\.ts$',t) and t!='vm-reconcile-absent-target-backoff.test.ts')
ONLY=re.compile(os.environ.get('ONLY') or '')
OF={STREAM:BATCH,DRIVER:BATCH,WINDOW:BATCH[2:]+BATCH[:2],PAGE:PAGES,SEND:PAGES,LIFE:PEERS,SCAN:SCANS}
DRIVER='packages/agent/src/sync/requester/exact-batch-stream-driver.ts'
READ="      try { incoming = await session.next(); } catch (cause) { endStream(new ExactBatchStreamFailure(cause)); }\n"
EARLY="      if (!incoming) { endStream(new ExactBatchStreamFailure(new Error('Exact batch ended without explicit completion'))); return; }\n"
REFUSED="      if (incoming.kind === K.REFUSE) { endStream(new ExactBatchRefusalError(window.refusal!, window.startedCount, window.atAssetBoundary)); return; }\n"
ACK="    } catch (cause) { endStream(new ExactBatchStreamFailure(cause)); }\n  };\n"
LEFT="      else if (progress.streamEnd) break;\n"
RACE="      await Promise.race([session.send(frame).then(() => { acknowledgedAssets += 1; }), streamEnd]);\n"
AFTER="    await Promise.all([Promise.race([reader, streamEnd]), committer]);\n"
ON="      if (stopped || progress.streamEnd) return;\n"
WAS="  return streamEnd?.aborted === true || !isTransportTimeoutError(signal.reason);\n"
FIRST="    const failure = progress.streamEnd?.reason ?? thrown;\n"
FINAL="      failsAgain: (error) => requestOffset > 0 && responderSessionFailure(error) === 'dropped',\n"
OWN="    return peerId === this.peerId ? undefined : peerId;\n"
LEFTOVER='''      const leftOver = recovery.continuationOrdinal !== undefined || recovery.kind === 'provider-continuation'
        ? ordinals
        : [];
'''
M=[
 (WINDOW,'nothing is handed out after a refusal',"    if (this.closed) return undefined;\n","    if (this.closed || this.refusalCode) return undefined;\n"),
 (WINDOW,'nothing can be stored after a refusal',"if (this.closed || this.activeCommit || !slot","if (this.closed || this.refusalCode || this.activeCommit || !slot"),
 (WINDOW,'what was stored during a refusal counts as failed',"      if (this.closed) throw new Error('Exact batch closed during physical commit');","      if (this.closed || this.refusalCode) throw new Error('Exact batch closed during physical commit');"),
 (WINDOW,'an unfinished asset is handed out',"if (!slot?.ended || slot.delivered","if (!slot || slot.delivered"),
 (STREAM,'a refusal ends the exchange at once',REFUSED,REFUSED.replace('{ endStream(','throw ').replace('); return; }',';')),
 (STREAM,'a failed read ends it at once',READ,READ.replace('endStream(','throw ').replace('(cause)); }','(cause); }')),
 (STREAM,'an early end ends it at once',EARLY,EARLY.replace('{ endStream(','throw ').replace('); return; }',';')),
 (STREAM,'an acknowledgement that fails ends it at once',ACK,ACK.replace('endStream(','throw ').replace('(cause)); }','(cause); }')),
 (STREAM,'acknowledges after the end',"    if (progress.streamEnd) return;\n    try {\n","    try {\n"),
 (STREAM,'an acknowledgement that stays keeps the exchange open',RACE,"      await session.send(frame); acknowledgedAssets += 1;\n"),
 (STREAM,'the end does not reach an acknowledgement that stays',"    streamEnded(); notify();\n","    notify();\n"),
 (STREAM,'nothing counts as acknowledged',"{ acknowledgedAssets += 1; }","{}"),
 (STREAM,'waits for ever after the end',LEFT,""),
 (STREAM,'the end wakes nobody',"    streamEnded(); notify();\n","    streamEnded();\n"),
 (STREAM,'the last reason counts, not the first',"    if (progress.streamEnd) return;\n    progress.streamEnd =","    progress.streamEnd ="),
 (STREAM,'after the last asset only the reader ends it',AFTER,"    await Promise.all([reader, committer]);\n"),
 (STREAM,'the end of the reading is not waited for',AFTER,"    await committer;\n"),
 # Alone, neither changes anything: the reader stops at the end, and nobody waits for what it still says.
 (STREAM,'what still arrives after the end counts, and the reading is waited for',None,None),
 (STREAM,'an end after the last asset is another failure',"    if (progress.streamEnd) throw progress.streamEnd.reason;\n    if (!batchEnded","    if (!batchEnded"),
 (STREAM,'a failure after the refusal hides it',FIRST,"    const failure = thrown;\n"),
 (STREAM,'time that runs out later counts as a cancellation',WAS,"  return true;\n"),
 (STREAM,'a later cancellation counts as time that ran out',WAS,"  return streamEnd?.aborted === true;\n"),
 (STREAM,'time that ran out before the end counts as a break',WAS,"  return !isTransportTimeoutError(signal.reason);\n"),
 (STREAM,'the signal of the session is not kept',"  progress.signal = session.signal;\n",""),
 (STREAM,'a cancelled stream counts as broken',"counts && failure instanceof ExactBatchStreamFailure","failure instanceof ExactBatchStreamFailure"),
 (STREAM,'a refusal to a cancelled fetch counts',"counts && cause instanceof ExactBatchRefusalError ?","cause instanceof ExactBatchRefusalError ?"),
 (STREAM,'a later abort counts as an earlier one',"aborted: session.signal.aborted };\n    streamEnded","get aborted() { return session.signal.aborted; } };\n    streamEnded"),
 (STREAM,'an earlier abort is forgotten',"aborted: session.signal.aborted };\n    streamEnded","aborted: false };\n    streamEnded"),
 (STREAM,'every end counts as aborted',"aborted: session.signal.aborted };\n    streamEnded","aborted: true };\n    streamEnded"),
 (STREAM,'what failed later is not told',"    if (thrown !== failure) progress.lateFailure = thrown;\n",""),
 (STREAM,'the first failure counts as a later one too',"    if (thrown !== failure) progress.lateFailure = thrown;\n","    progress.lateFailure = thrown;\n"),
 (DRIVER,'the log does not tell what failed later',"    + (partial?.lateFailure === undefined ? '' : ` late=${short(partial.lateFailure)}`);\n","    ;\n"),
 (STREAM,'a new asset wakes nobody',"notify(); return; }\n      notify();\n","notify(); return; }\n"),
 (STREAM,'goes on storing when the fetch is cancelled',"window.commitAsset(asset, commit, { signal })","window.commitAsset(asset, commit)"),
 (PAGE,'does not ask again for an asset without room',"  return message.includes('export unavailable') ? 'no-room' : 'dropped';\n","  return 'dropped';\n"),
 (PAGE,'an asset without room says nothing about the session',"  return responderSessionFailure(err) !== undefined;\n","  return responderSessionFailure(err) === 'dropped';\n"),
 (PAGE,'asks again for a later page',FINAL,""),
 (PAGE,'does not ask again for the first page',FINAL,FINAL.replace('requestOffset > 0 && ','')),
 (PAGE,'does not ask again for a later page after any failure',FINAL,FINAL.replace(" && responderSessionFailure(error) === 'dropped'",'')),
 (SEND,'a final failure is repeated',"        && params.failsAgain?.(error) !== true\n",""),
 (SEND,'nothing is repeated without the question',"params.failsAgain?.(error) !== true","params.failsAgain?.(error) === false"),
 (LIFE,'prefers itself',OWN,"    return peerId;\n"),
 (LIFE,'prefers nobody',OWN,"    return undefined;\n"),
 (LIFE,'prefers only itself',OWN,OWN.replace('===','!==')),
 (SCAN,'scan: what a request for the whole pass left is forgotten',LEFTOVER,LEFTOVER.replace(" || recovery.kind === 'provider-continuation'",'')),
 (SCAN,'scan: only a request for the whole pass counts',LEFTOVER,LEFTOVER.replace('recovery.continuationOrdinal !== undefined || ','')),
 (SCAN,'scan: also when every peer was asked',LEFTOVER,LEFTOVER.replace("=== 'provider-continuation'","=== 'provider-continuation' || recovery.kind === 'exhausted'")),
 (SCAN,'scan: every pass counts',LEFTOVER,LEFTOVER.replace(': []',': ordinals')),
 (SCAN,'scan: no pass counts',LEFTOVER,LEFTOVER.replace('? ordinals','? []')),
]
def lateCounts(text):
    assert text.count(ON)==1 and text.count(AFTER)==1
    return text.replace(ON,"      if (stopped) return;\n").replace(AFTER,"    await Promise.all([reader, committer]);\n")
M=[(f,n,src[f],lateCounts(src[f])) if a is None else (f,n,a,b) for f,n,a,b in M if ONLY.search(n)]
T=list(dict.fromkeys(t for m in M for t in OF[m[0]]))
BEFORE=list(T)
T+=[t for t in PASSES if any(m[0]==SCAN for m in M) and int(sys.argv[1])==0]
# And every other file that names the stream.
if int(sys.argv[1])==0:
    T+=sorted(t for t in os.listdir('packages/agent/test') if t.endswith('.test.ts') and t not in T and re.search(r'exact-batch|ExactBatch',open('packages/agent/test/'+t,encoding='utf8').read()))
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
if part==0 and not os.environ.get('ONLY'):
    # The code before the corrections, with the new tests.
    for f in FILES:
        subprocess.run(['git','show',f'{os.environ["QA_BEFORE"]}:{f}'],stdout=open(f,'w'),check=True)
    print('noticed  the code before',run(BEFORE,False,12),flush=True)
    for f in FILES: put(f,src[f])
for k,(f,n,a,b) in enumerate(M):
    if k%parts!=part: continue
    put(f,src[f].replace(a,b)); r=run(OF[f])
    print(('noticed ' if r else 'MISSED  ')+n,r,flush=True)
    if not r: missed.append(n)
    put(f,src[f])
print('RESULT part',part,'missed',missed)
