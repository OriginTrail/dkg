# Deliberate mistakes in "look at a private graph's member list every 15 minutes, or when it changes" (#4531, first point, second part).
# run.py PART PARTS, from the root of the repository.
import subprocess,os,re,sys
LOOP,OWNER='packages/agent/src/rfc64/catalog-authority-refresh-loop-v1.ts','packages/agent/src/rfc64/public-catalog-workload-owner-v1.ts'
AGENT,LIFE='packages/agent/src/dkg-agent-rfc64-catalog.ts','packages/agent/src/dkg-agent-lifecycle.ts'
FILES=[LOOP,OWNER,AGENT,LIFE]
src={f:open(f,encoding='utf8').read() for f in FILES}
def put(f,text): open(f,'w',encoding='utf8').write(text)
CONFIG=os.path.abspath('.github/mistakes/src.config.mjs')
T=['rfc64-catalog-authority-refresh-loop-v1.test.ts','membership-persist-reconciliation.typechecked.test.ts','member-list-takes-effect.test.ts','rfc64-public-catalog-workload-owner-v1.test.ts','rfc64-catalog-authority-refresh-binding-v1.test.ts']
FULL="    if (changedContextGraphId === undefined) this.#fullPassRequested = true;\n"
USED="    if (everyGraph) this.#intervals -= intervals;\n"
EVERY="    const everyGraph = onlyContextGraphIds === null\n      && intervals >="
KEPT="        if (!requestedContextGraphIds.has(contextGraphId) && this.#lanes.has(contextGraphId)) {\n          this.#changedContextGraphIds.add(contextGraphId);\n        }\n"
WATCHES="        return row !== undefined && (rfc64CatalogResponsibilityRegistryForV1(this, this.config.rfc64CatalogExecutionPlan)\n"
LOOK="          this.rfc64PublicCatalogOwnerV1.requestAuthorityRefresh(contextGraphId);\n        } else"
GONE="      if (gone.length > 0 && this.hasLocalAgentInGate(gone)) {\n"
OWN="    }, followed ? { reconcile: false } : {});\n"
SEEN="    if (followed) this.rfc64PublicCatalogOwnerV1.requestAuthorityRefresh();\n"
M=[
 (LOOP,'every event is a step of the pace',FULL,FULL+"    if (changedContextGraphId === undefined) this.#intervals += 1;\n"),
 (LOOP,'the timer is no step of the pace',"        this.#intervals += 1;\n",""),
 (LOOP,'the timer counts, but asks for no pass',"        this.#intervals += 1;\n        this.trigger();\n","        this.#intervals += 1;\n"),
 (LOOP,'a pass over all graphs forgets the intervals that came meanwhile',USED,"    if (everyGraph) this.#intervals = 0;\n"),
 (LOOP,'a pass over all graphs does not start the count again',USED,""),
 (LOOP,'a pass that ended early used up its turn',"    const intervals = this.#intervals;\n","    const intervals = this.#intervals; if (onlyContextGraphIds === null && intervals >= 3) this.#intervals = 0;\n"),
 (LOOP,'a pass for one graph takes the place of one over all',EVERY,"    const everyGraph = intervals >="),
 (LOOP,'a changed graph is only looked at when the chain shows a change',"    if (changed) return true;\n",""),
 (LOOP,'a changed graph is not looked at again when a look was running',"    if (changed) return true;\n","    if (changed) return !this.#task.running;\n"),
 (LOOP,'a look at a changed graph that came to nothing is not made up for',"force: force || changed, request","force, request"),
 (LOOP,'a changed graph is forgotten when the pass ends early',KEPT,""),
 (LOOP,'a changed graph asks for a pass over all','onlyThese ? new Set([...dueRetryContextGraphIds, ...changedContextGraphIds]) : null','null'),
 (LOOP,'a changed graph waits while the index cannot be read','projectedFailure === undefined && changedContextGraphIds.size === 0','projectedFailure === undefined'),
 (LOOP,'the graphs that can be looked at without the index leave out the changed ones',"          ...changedContextGraphIds,\n        ]);","        ]);"),
 (LOOP,'a changed graph stays changed for ever',"    this.#changedContextGraphIds.clear();\n    const requestedContextGraphIds","    const requestedContextGraphIds"),
 (OWNER,'the graph that changed is not passed on',"requestAuthorityRefresh(changedContextGraphId?: string)","requestAuthorityRefresh(_unused?: string, changedContextGraphId?: string)"),
 (AGENT,'a registered graph is not watched',WATCHES,"        return row !== undefined && row.onChainId === undefined && (rfc64CatalogResponsibilityRegistryForV1(this, this.config.rfc64CatalogExecutionPlan)\n"),
 (AGENT,'a changed list asks for a pass without naming its graph',LOOK,"          this.rfc64PublicCatalogOwnerV1.requestAuthorityRefresh();\n        } else"),
 (AGENT,'a changed list only asks whether to follow the graph',LOOK,"          this.scheduleRfc64CatalogResponsibilityReconciliationV1(contextGraphId);\n        } else"),
 (AGENT,'the own agent leaves and nobody asks',GONE,"      if (false) {\n"),
 (AGENT,'any member leaves and it asks',GONE,"      if (gone.length > 0) {\n"),
 (LIFE,'the own record always asks',OWN,"    });\n"),
 (LIFE,'the own record never asks',OWN,"    }, { reconcile: false });\n"),
 (LIFE,'the own record is no moment to look for changes any more',SEEN,""),
 (LIFE,'the own record does not ask for a graph that was left',"    const followed = (sub?.subscribed === true || sub?.coreHosted === true)\n      && this","    const followed = this"),
 (LIFE,'without a store the own record asks',"      if (options?.reconcile !== false) {\n","      if (true) {\n"),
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
    # The code before the correction.
    for f in FILES: subprocess.run(['git','show',f'{os.environ["QA_BEFORE"]}:{f}'],stdout=open(f,'w')) 
    print('noticed  the code before',run(False),flush=True)
    for f in FILES: put(f,src[f])
for k,(f,n,a,b) in enumerate(M):
    if k%parts!=part: continue
    put(f,src[f].replace(a,b)); r=run()
    print(('noticed ' if r else 'MISSED  ')+n,r,flush=True)
    if not r: missed.append(n)
    put(f,src[f])
print('RESULT part',part,'missed',missed)
