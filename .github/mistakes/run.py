# Deliberate mistakes in "read a private graph's member list once per exchange" (#4531, first point), one at a time.
# run.py PART PARTS, from the root of the repository.
import subprocess,os,re,sys
A='packages/agent/src/rfc64/'
POLICY,EXCHANGE,LANE=A+'catalog-access-policy-v1.ts','packages/agent/src/internal/catalog-exchange.ts',A+'catalog-replay-peer-lane-v1.ts'
PULL,HEADS,ROUND,ANSWER=A+'public-catalog-receiver-v1.ts',A+'public-catalog-head-delivery-v1.ts',A+'catalog-replay-recovery-runtime-v1.ts',A+'catalog-replay-snapshot-runtime-v1.ts'
NEWEST=A+'public-catalog-service-v1.ts'
FILES=[POLICY,EXCHANGE,LANE,PULL,HEADS,ROUND,ANSWER,NEWEST]
src={f:open(f,encoding='utf8').read() for f in FILES}
def put(f,text): open(f,'w',encoding='utf8').write(text)
CONFIG=os.path.abspath('.github/mistakes/src.config.mjs')
T=['rfc64-catalog-access-policy-v1.test.ts','rfc64-private-graph-join-reads.integration.test.ts','rfc64-catalog-replay-physical-bounds.test.ts']
KNOWN="const ownMembershipKnown = scopedGeneration === held\n      || isOwnMembershipKnownInExchange(held, boundary);"
NOTE="    if (!ownMembershipKnown) noteOwnMembershipInExchange(held, boundary, askedAt);\n"
ASKED="    const askedAt = performance.now();\n"
REFUSE="    if (localAgentAddress === null) return null;\n    // A future"
CURRENT="    if (this.#byKey.get(key) !== held) return null;\n    const localMember"
M=[
 (POLICY,'does not share at all',KNOWN,"const ownMembershipKnown = scopedGeneration === held;"),
 (POLICY,'never reads the chain in an exchange',KNOWN,"const ownMembershipKnown = true || isOwnMembershipKnownInExchange(held, boundary);"),
 (POLICY,'keeps a refusal',REFUSE,"    if (localAgentAddress === null) { noteOwnMembershipInExchange(held, boundary, askedAt); return null; }\n    // A future"),
 (POLICY,'keeps the answer before it is compared with the list',ASKED,ASKED+"    noteOwnMembershipInExchange(held, boundary, askedAt);\n"),
 (POLICY,'counts from the answer',NOTE,"    if (!ownMembershipKnown) noteOwnMembershipInExchange(held, boundary, performance.now());\n"),
 (POLICY,'extends the time with every use',NOTE,"    noteOwnMembershipInExchange(held, boundary, askedAt);\n"),
 (POLICY,'lets a stranger pass the first check',"    if (remoteMember === undefined) return null;\n    const own","    const own"),
 (POLICY,'does not look whether the list changed meanwhile',CURRENT,"    const localMember"),
 (POLICY,'does not ask for its own agent when it is known',"ownMembershipKnown ? localAuthorizationScope(held) : undefined","undefined"),
 (EXCHANGE,'holds the answer for a minute',"EXCHANGE_OWN_MEMBERSHIP_MS = 5_000","EXCHANGE_OWN_MEMBERSHIP_MS = 60_000"),
 (EXCHANGE,'holds the answer one moment too long',"performance.now() - askedAt < CATALOG","performance.now() - askedAt <= CATALOG"),
 (EXCHANGE,'holds the answer without a limit',"askedAt !== undefined && performance.now() - askedAt < CATALOG_EXCHANGE_OWN_MEMBERSHIP_MS;","askedAt !== undefined;"),
 (EXCHANGE,'goes by the answer to an earlier list',"{ active: true, askedAt: new WeakMap() }","{ active: true, askedAt: (() => { let at: any; return { get: () => at, set: (_: any, value: any) => { at = value; } }; })() as any }"),
 (EXCHANGE,'goes on after its end',"      exchange.active = false;\n",""),
 (EXCHANGE,'an exchange inside of it is one of its own',"if (exchanges.getStore()?.active === true) return","if (false) return"),
 (EXCHANGE,'joins an exchange that has ended',"if (exchanges.getStore()?.active === true) return","if (exchanges.getStore() !== undefined) return"),
 (EXCHANGE,'all exchanges share one memory',"const exchange: CatalogExchange = { active: true, askedAt: new WeakMap() };","const exchange: CatalogExchange = { active: true, askedAt: (globalThis as any).qaAskedAt ??= new WeakMap() };"),
 (EXCHANGE,'what a peer sends is no exchange',"? incoming.get(held)?.get(transfer.remotePeerId)","? undefined"),
 (EXCHANGE,'all peers share one answer',"? incoming.get(held)?.get(transfer.remotePeerId)","? [...(incoming.get(held)?.values() ?? [])].at(-1)"),
 (EXCHANGE,'takes what a peer sends for its own',"return operation.endsWith('-inbound');","return false;"),
 (EXCHANGE,'takes its own transfers for what a peer sends',"return operation.endsWith('-inbound');","return true;"),
 (EXCHANGE,'an answer for a peer counts for its own transfers, too',": exchange?.active === true ? exchange.askedAt.get(held) : undefined;",": exchange?.active === true ? exchange.askedAt.get(held) : incoming.get(held)?.get(transfer.remotePeerId);"),
 (EXCHANGE,'forgets the other peers with every answer',"    if (askedAt - earlier < CATALOG_EXCHANGE_OWN_MEMBERSHIP_MS) break;\n",""),
 (EXCHANGE,'what a peer sends goes by the answer to an earlier list',"const incoming = new WeakMap<object, Map<string, number>>();","const incoming = (() => { let all: Map<string, number> | undefined; return { get: (_: object) => all, set: (_: object, value: Map<string, number>) => { all = value; } }; })();"),
 (LANE,'a waiting operation runs with the settings of the one before it',"return callersWork(); })","return work(); })"),
 (PULL,'fetching a list is no exchange',"await withCatalogExchange(() => this.#reconciler.reconcileHead(","await (async (work: () => any) => work())(() => this.#reconciler.reconcileHead("),
 (HEADS,'delivering a list is no exchange',"this.#runFanout(() => withCatalogExchange(","this.#runFanout(() => (async (work: () => any) => work())("),
 (HEADS,'announcing a list is no exchange',"const sending = withCatalogExchange(","const sending = (async (work: () => any) => work())("),
 (ROUND,'asking the peers is no exchange',"await withCatalogExchange(() => Promise.allSettled(","await (async (work: () => any) => work())(() => Promise.allSettled("),
 (ANSWER,'sending all lists is no exchange',"await withCatalogExchange(() => input.deliver(prepared))","await input.deliver(prepared)"),
 (NEWEST,'asking for the newest version of a list is no exchange',"return withCatalogExchange(() => this.#synchronizeCurrentCatalogHeadFromProviders(input));","return this.#synchronizeCurrentCatalogHeadFromProviders(input);"),
 (ANSWER,'sending the lists of one graph is no exchange',"await withCatalogExchange(() => input.deliver(snapshot.prepared))","await input.deliver(snapshot.prepared)"),
]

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
for f,n,a,b in M: assert src[f].count(a)==1 and a!=b,(src[f].count(a),n)
part,parts=int(sys.argv[1]),int(sys.argv[2]); missed=[]
control=run(False); print('control',control,flush=True)
if control: sys.exit(1)
if part==0:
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
