# Deliberate mistakes in "read a private graph's member list once per exchange" (#4531, first point), one at a time.
# run.py PART PARTS, from the root of the repository.
import subprocess,os,re,sys
A='packages/agent/src/rfc64/'
POLICY,EXCHANGE,LANE=A+'catalog-access-policy-v1.ts','packages/agent/src/internal/catalog-exchange.ts',A+'catalog-replay-peer-lane-v1.ts'
PULL,HEADS,ROUND,ANSWER=A+'public-catalog-receiver-v1.ts',A+'public-catalog-head-delivery-v1.ts',A+'catalog-replay-recovery-runtime-v1.ts',A+'catalog-replay-snapshot-runtime-v1.ts'
NEWEST,AGENT=A+'public-catalog-service-v1.ts','packages/agent/src/dkg-agent-rfc64-catalog.ts'
FILES=[POLICY,EXCHANGE,LANE,PULL,HEADS,ROUND,ANSWER,NEWEST,AGENT]
src={f:open(f,encoding='utf8').read() for f in FILES}
def put(f,text): open(f,'w',encoding='utf8').write(text)
CONFIG=os.path.abspath('.github/mistakes/src.config.mjs')
T=['rfc64-catalog-access-policy-v1.test.ts','rfc64-private-graph-join-reads.integration.test.ts','rfc64-catalog-replay-physical-bounds.test.ts','private-graph-member-proof.test.ts']
NAMED="    const named = OPERATIONS[boundary.operation].startedBy === 'this-node' ? ownMemberInExchange(held) : undefined;\n"
KNOWN="    const known = scopedGeneration === held ? [...held.members.keys()] : named && [named];\n"
FOUND="    let localAgentAddress = known === undefined ? null\n      : await this.#resolveLocalMemberAddress(boundary.contextGraphId, localAuthorizationScope(held, known));\n"
AGAIN="    if (localAgentAddress === null && scopedGeneration !== held) {\n"
NOTE="      noteOwnMemberInExchange(held, askedAt, localAgentAddress !== null && held.members.has(localAgentAddress) ? localAgentAddress : undefined);\n"
CURRENT="    if (this.#byKey.get(key) !== held) return null;\n\n    const servingMember"
LATEST="latest === undefined || latest.askedAt <= askedAt"
INBOUND=["announce","head-replay","fetch","catalog-object-fetch","ka-bundle-fetch"]
M=[
 (POLICY,'does not share at all',NAMED,"    const named = undefined as EvmAddressV1 | undefined;\n"),
 (POLICY,'never reads the chain in an exchange',KNOWN,"    const known = [...held.members.keys()];\n"),
 (POLICY,'goes by any agent of this node on the accepted list',KNOWN,"    const known = scopedGeneration === held || named ? [...held.members.keys()] : undefined;\n"),
 (POLICY,'an agent that is not on the accepted list counts',NOTE,"      noteOwnMemberInExchange(held, askedAt, localAgentAddress ?? undefined);\n"),
 (POLICY,'a later no does not count',NOTE,"      if (localAgentAddress !== null && held.members.has(localAgentAddress)) noteOwnMemberInExchange(held, askedAt, localAgentAddress);\n"),
 (POLICY,'counts from the answer',NOTE,NOTE.replace("askedAt","performance.now()")),
 (POLICY,'extends the time with every use',AGAIN,"    if (localAgentAddress !== null) noteOwnMemberInExchange(held, performance.now(), localAgentAddress);\n"+AGAIN),
 (POLICY,'refuses when the node has another agent now',AGAIN,"    if (known === undefined) {\n"),
 (POLICY,'goes by the named agent without looking whether the node has it',FOUND,FOUND.replace(": await this",": named ?? await this")),
 (EXCHANGE,'the answer that comes in last counts',"if ("+LATEST+") answers","answers"),
 (EXCHANGE,'the first answer stays',LATEST,"latest === undefined"),
 (POLICY,'lets somebody else pass the first check',"    if (remoteMember === undefined) return null;\n"+NAMED,NAMED),
 (POLICY,'does not look whether the list changed meanwhile',CURRENT,"\n    const servingMember"),
 (EXCHANGE,'holds the answer for a minute',"EXCHANGE_OWN_MEMBERSHIP_MS = 5_000","EXCHANGE_OWN_MEMBERSHIP_MS = 60_000"),
 (EXCHANGE,'holds the answer one moment too long',"performance.now() - answer.askedAt >= CATALOG","performance.now() - answer.askedAt > CATALOG"),
 (EXCHANGE,'holds the answer without a limit',"answer === undefined || performance.now() - answer.askedAt >= CATALOG_EXCHANGE_OWN_MEMBERSHIP_MS","answer === undefined"),
 (EXCHANGE,'goes by the answer to an earlier list',"outer.answers : new WeakMap()","outer.answers : (() => { let at: any; return { get: () => at, set: (_: any, value: any) => { at = value; } } as any; })()"),
 (EXCHANGE,'goes on after its end',"      exchange.active = false;\n",""),
 (EXCHANGE,'an exchange inside of it is one of its own',"outer?.active === true ? outer.answers : new WeakMap()","new WeakMap()"),
 (EXCHANGE,'joins an exchange that has ended',"outer?.active === true ?","outer !== undefined ?"),
 (EXCHANGE,'all exchanges share one memory',"outer.answers : new WeakMap()","outer.answers : ((globalThis as any).qaOneMemory ??= new WeakMap())"),
 (EXCHANGE,'an exchange inside of it ends with the outer one',"  const outer = exchanges.getStore();\n","  const outer = exchanges.getStore();\n  if (outer?.active === true) return await work();\n"),
 (POLICY,'shares the answer with what a peer asks for',NAMED,"    const named = ownMemberInExchange(held);\n"),
 (POLICY,'goes by the first answer about the peer',"const remoteAgentAddress = await this.#resolveRemoteMemberAddress(\n      boundary.remotePeerId,\n      boundary.contextGraphId,\n    );","const seen: Map<string, any> = ownMemberInExchange(held) !== undefined ? ((this as any).qaSeen ??= new Map()) : ((this as any).qaSeen = new Map());\n    const now = await this.#resolveRemoteMemberAddress(boundary.remotePeerId, boundary.contextGraphId);\n    if (!seen.has(boundary.remotePeerId)) seen.set(boundary.remotePeerId, now);\n    const remoteAgentAddress = seen.get(boundary.remotePeerId);"),
 (POLICY,'looks at the age before the peer is looked up',None,None),
 (POLICY,'takes the first member of the list for its own agent',FOUND,FOUND.replace(";\n"," ?? known[0]!;\n")),
 (AGENT,'reports a peer it cannot know yet as refused',"    if (signedWallet === undefined && !confirmed) noteRfc64CatalogPolicyUndecidedV1();\n",""),
 (AGENT,'reports somebody else as not checked',"if (signedWallet === undefined && !confirmed)","if (signedWallet === undefined)"),
 (AGENT,'reports a peer that has signed as not checked',"if (signedWallet === undefined && !confirmed)","if (!confirmed)"),
 (LANE,'a waiting operation runs with the settings of the one before it',"return callersWork(); })","return work(); })"),
 (PULL,'fetching a list is no exchange',"await withCatalogExchange(() => this.#reconciler.reconcileHead(","await (async (work: () => any) => work())(() => this.#reconciler.reconcileHead("),
 (HEADS,'delivering a list is no exchange',"this.#runFanout(() => withCatalogExchange(","this.#runFanout(() => (async (work: () => any) => work())("),
 (HEADS,'announcing a list is no exchange',"const sending = withCatalogExchange(","const sending = (async (work: () => any) => work())("),
 (ROUND,'asking the peers is no exchange',"await withCatalogExchange(() => Promise.allSettled(","await (async (work: () => any) => work())(() => Promise.allSettled("),
 (ANSWER,'sending all lists is no exchange',"await withCatalogExchange(() => input.deliver(prepared))","await input.deliver(prepared)"),
 (NEWEST,'asking for the newest version of a list is no exchange',"return withCatalogExchange(() => this.#synchronizeCurrentCatalogHeadFromProviders(input));","return this.#synchronizeCurrentCatalogHeadFromProviders(input);"),
 (ANSWER,'sending the lists of one graph is no exchange',"await withCatalogExchange(() => input.deliver(snapshot.prepared))","await input.deliver(snapshot.prepared)"),
]
for op in INBOUND:
    for way,by,other in (('inbound','peer','this-node'),('outbound','this-node','peer')):
        side='serving' if (way=='inbound')!=(op=='announce') else 'receiving'
        line=f"  '{op}-{way}': {{ direction: '{side}', startedBy: '{by}' }},\n"
        M.append((POLICY,f'{op}-{way} counts as started by the other side',line,line.replace(by,other)))

def run(stop=True):
    bad=[]
    for t in T:
        try:
            r=subprocess.run(['npx','--no-install','vitest','run','--config',CONFIG,f'test/{t}'],cwd='packages/agent',capture_output=True,text=True,stdin=subprocess.DEVNULL,timeout=400,env=dict(os.environ,NO_COLOR='1'))
            o=r.stdout+r.stderr; failed=r.returncode!=0
        except subprocess.TimeoutExpired: o='took more than 400 seconds'; failed=True
        names=re.findall(r'× (.{0,110})',o)
        why=[re.sub(r'\s+',' ',x)[:150] for x in re.findall(r'(?:AssertionError|Error): (.{0,160})',o)][:2]
        if failed or names or not re.search(r'Tests .*passed',o): bad.append((t[:34],names[:2] or 'NO RESULT '+o[-300:].replace('\n',' '),why))
        if bad and stop: break
    return bad
def looksEarly(text):
    peer='    const remoteAgentAddress = await this.#resolveRemoteMemberAddress('
    known=NAMED
    assert text.count(peer)==1 and text.count(known)==1
    return text.replace(known,'').replace(peer,known+peer)
M=[(f,n,src[f],looksEarly(src[f])) if a is None else (f,n,a,b) for f,n,a,b in M]
for f,n,a,b in M: assert src[f].count(a)==1 and a!=b,(src[f].count(a),n)
M=[m for m in M if re.search(os.environ.get('ONLY','.'),m[1])]
part,parts=int(sys.argv[1]),int(sys.argv[2]); missed=[]
control=run(False); print('control',control,flush=True)
if control: sys.exit(1)
if part==0 and not os.environ.get('ONLY'):
    # The code before the correction: every place reads for itself, for strangers too.
    for f in FILES: subprocess.run(['git','show',f'{os.environ["QA_BEFORE"]}:{f}'],stdout=open(f,'w')) if f!=EXCHANGE else None
    print('noticed  the code before',run(False),flush=True)
    for f in FILES: put(f,src[f])
for k,(f,n,a,b) in enumerate(M):
    if k%parts!=part: continue
    put(f,src[f].replace(a,b)); r=run()
    print(('noticed ' if r else 'MISSED  ')+n,r,flush=True)
    if not r: missed.append(n)
    put(f,src[f])
print('RESULT part',part,'missed',missed)
