# Deliberate mistakes in "look at a private graph's member list every 15 minutes, or when it changes" (#4531, first point, second part).
# run.py PART PARTS, from the root of the repository.
import subprocess,os,re,sys
LOOP,OWNER='packages/agent/src/rfc64/catalog-authority-refresh-loop-v1.ts','packages/agent/src/rfc64/public-catalog-workload-owner-v1.ts'
AGENT,LIFE='packages/agent/src/dkg-agent-rfc64-catalog.ts','packages/agent/src/dkg-agent-lifecycle.ts'
BIND,DKG='packages/agent/src/rfc64/catalog-authority-refresh-binding-v1.ts','packages/agent/src/dkg-agent.ts'
LOOKS,WATCH='packages/agent/src/internal/authority-looks.ts','packages/agent/src/internal/member-list-watch.ts'
PROOF,GRAPHS,BASE='packages/agent/src/private-graph-member-proof.ts','packages/agent/src/dkg-agent-context-graph.ts','packages/agent/src/dkg-agent-base.ts'
FILES=[LOOP,OWNER,AGENT,LIFE,BIND,DKG,LOOKS,WATCH,PROOF,GRAPHS,BASE]
src={f:open(f,encoding='utf8').read() for f in FILES}
def put(f,text): open(f,'w',encoding='utf8').write(text)
CONFIG=os.path.abspath('.github/mistakes/src.config.mjs')
T=['member-readmission.integration.test.ts','member-readmission.test.ts','rfc64-catalog-authority-refresh-loop-v1.test.ts','membership-persist-reconciliation.typechecked.test.ts','member-list-takes-effect.test.ts','rfc64-public-catalog-workload-owner-v1.test.ts','rfc64-catalog-authority-refresh-binding-v1.test.ts']
FULL="    if (changedContextGraphId === undefined) this.#fullPassRequested = true;\n"
USED="    if (everyGraph) this.#intervals -= intervals;\n"
EVERY="    const everyGraph = onlyContextGraphIds === null\n      && intervals >="
KEPT="        if (!requestedContextGraphIds.has(contextGraphId) && this.#lanes.has(contextGraphId)) {\n          this.#changedContextGraphIds.add(contextGraphId);\n        }\n"
WATCHES="        return row !== undefined && (rfc64CatalogResponsibilityRegistryForV1(this, this.config.rfc64CatalogExecutionPlan)\n"
LOOK="          this.rfc64PublicCatalogOwnerV1.requestAuthorityRefresh(contextGraphId);\n        } else"
ASKS='\n        && asksAboutList(this, contextGraphId, authorityGenerationChanged)) {\n'
WHO='this.findRfc64CatalogLocalAgentsV1(contextGraphId, members).length === 0'
MEMBERS="      if (authority.source === 'finalized-chain' && members !== null\n"
DIFFER="          memberListsDiffer = current.length !== indexed.size || current.some((address) => !indexed.has(address));\n"
CAME='            this.#acceptedRevision = undefined;\n            this.armFailureRetry();\n'
FAILED='          this.#acceptedRevision = undefined;\n          onFailure('
FORCE="          force(contextGraphId),\n"
FORCED="        force(contextGraphId),\n        changedContextGraphIds"
PAUSE='FIRST_REPEAT_MS * 2 ** repeat.looks'
OTHERS='    if (others > 0) running.set(contextGraphId, others);\n    else running.delete(contextGraphId);\n'
FOLLOWED="      const unwatchedBefore = transition.previous.responsibilityReason !== 'private-membership';\n"
STILL='      if (unwatchedBefore && startLooksAfresh(this, contextGraphId)) {\n'
END='  if (known?.timer) clearTimeout(known.timer);\n  return repeats.delete(contextGraphId);\n'
BEGIN='      if ((last.has(contextGraphId) && !unwatchedBefore) || '
UNSEEN='      if (unwatchedBefore && acceptedBefore) written.add(contextGraphId);\n'
BACK='    if (readmissions.size > 0) this.contextGraphMetaProjection.markDirty(contextGraphId);\n'
TAKEN='    try { await settleFormerMembers(store, contextGraphId, readmissions); } finally { markDirty(contextGraphId); }\n'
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
 (LOOP,'a changed graph is forgotten when the pass ends early',KEPT,""),
 (LOOP,'a changed graph asks for a pass over all','onlyThese ? new Set([...dueRetryContextGraphIds, ...changedContextGraphIds]) : null','null'),
 (LOOP,'a changed graph waits while the index cannot be read','projectedFailure === undefined && changedContextGraphIds.size === 0','projectedFailure === undefined'),
 (LOOP,'the graphs that can be looked at without the index leave out the changed ones',"          ...changedContextGraphIds,\n        ]);","        ]);"),
 (LOOP,'a changed graph stays changed for ever',"    this.#changedContextGraphIds.clear();\n    const requestedContextGraphIds","    const requestedContextGraphIds"),
 (OWNER,'the graph that changed is not passed on',"requestAuthorityRefresh(changedContextGraphId?: string)","requestAuthorityRefresh(_unused?: string, changedContextGraphId?: string)"),
 (AGENT,'a registered graph is not watched',WATCHES,"        return row !== undefined && row.onChainId === undefined && (rfc64CatalogResponsibilityRegistryForV1(this, this.config.rfc64CatalogExecutionPlan)\n"),
 (AGENT,'a changed list asks for a pass without naming its graph',LOOK,"          this.rfc64PublicCatalogOwnerV1.requestAuthorityRefresh();\n        } else"),
 (AGENT,'a changed list only asks whether to follow the graph',LOOK,"          this.scheduleRfc64CatalogResponsibilityReconciliationV1(contextGraphId);\n        } else"),
 (AGENT,'the own agent leaves and nobody asks',MEMBERS,"      if (members !== null && members.length < 0\n"),
 (AGENT,'every accepted list asks',WHO,'members.length > 0'),
 (AGENT,'each look at the same list asks again',ASKS,') {\n'),
 (AGENT,'a changed list has to wait',ASKS,'\n        && asksAboutList(this, contextGraphId, false)) {\n'),
 (AGENT,'an agent that is only registered here counts',WHO,'!this.hasLocalAgentInGate(members)'),
 (AGENT,'two own agents on the list count as none',WHO,WHO.replace('=== 0','!== 1')),
 (AGENT,'the first of two own agents stands for the node','    return agents.length === 1 ? agents[0]! : null;\n','    return agents[0] ?? null;\n'),
 (AGENT,'the two lists are never compared',DIFFER,""),
 (AGENT,'only their lengths are compared',DIFFER,"          memberListsDiffer = current.length !== indexed.size;\n"),
 (AGENT,'a member that only the index names is no difference',DIFFER,"          memberListsDiffer = current.some((address) => !indexed.has(address));\n"),
 (AGENT,'what the owner has said already is a difference',"          const current = localRoster.filter((address) => !revokedAgents.has(address));\n          memberListsDiffer","          const current = localRoster.filter((address) => !revokedAgents.has(address)); snapshot.participantAgents.forEach((address) => indexed.add(address));\n          memberListsDiffer"),
 (AGENT,'a look is not counted as running',"    return duringAuthorityLook(this, contextGraphId, async () => {\n","    return (async (_agent: unknown, _id: string, look: () => Promise<Rfc64ReleaseNativeAuthoritySnapshotV1 | null>) => look())(this, contextGraphId, async () => {\n"),
 (AGENT,'a graph without accepted authority counts as settled',"?.state !== 'accepted'\n      && !isAuthorityLookRunning","?.state === undefined\n      && !isAuthorityLookRunning"),
 (AGENT,'following again is not told',FOLLOWED,"      const unwatchedBefore = false as boolean;\n"),
 (AGENT,'the watch does not hear that an authority still counts',"unwatchedBefore, !this.isRfc64CatalogAuthorityUnsettledV1(contextGraphId));","unwatchedBefore, false);"),
 (AGENT,'lists that still differed are not looked at when the node follows again',STILL,"      if (unwatchedBefore && startLooksAfresh(this, contextGraphId) && contextGraphId === '') {\n"),
 (AGENT,'every decision looks at them at once',STILL,"      if (startLooksAfresh(this, contextGraphId)) {\n"),
 (LOOP,'a superseded look leaves the earlier revision accepted',CAME,"            this.armFailureRetry();\n"),
 (LOOP,'a failed look leaves the earlier revision accepted',FAILED,"          onFailure("),
 (AGENT,'compares with every member that the index names',"new Set<string>(chainRoster.participantAgents.filter(","new Set<string>(snapshot.participantAgents.filter("),
 (LOOP,'an accepted look is not remembered',"          if (target.revision !== null) this.#acceptedRevision = target.revision;\n",""),
 (LOOP,'nobody asks whether the graph lost its authority',"      everyGraph || this.options.isUnsettled?.(contextGraphId) === true\n","      everyGraph && contextGraphId !== ''\n"),
 (LOOP,'the lane is not told why it is asked',FORCED,"        everyGraph,\n        changedContextGraphIds"),
 (BIND,'the question is not passed on',"    ...(binding.isUnsettled === undefined ? {} : { isUnsettled: binding.isUnsettled }),\n",""),
 (DKG,'the agent does not answer it',"      isUnsettled: (contextGraphId) => this.isRfc64CatalogAuthorityUnsettledV1(contextGraphId),\n",""),
 (LOOKS,'no look is running',"  return looksOf(agent).running.has(contextGraphId);\n","  return looksOf(agent).running.has('') && contextGraphId === '';\n"),
 (LOOKS,'the first look that ends counts for all',OTHERS,"    if (others >= 0) running.delete(contextGraphId);\n"),
 (LOOKS,'the repeated look does not come',"    repeat.timer = null;\n    look();\n","    repeat.timer = null;\n"),
 (LOOKS,'the pauses do not grow',PAUSE,'FIRST_REPEAT_MS'),
 (LOOKS,'the pauses grow without an end','Math.min('+PAUSE+', MAX_REPEAT_MS)','('+PAUSE+')'),
 (LOOKS,'a look in between puts it off',"  if (known?.timer) return;\n","  if (known?.timer) clearTimeout(known.timer);\n"),
 (LOOKS,'one that is no longer needed still comes',END,'  return repeats.delete(contextGraphId);\n'),
 (LOOKS,'the next difference goes on with the last pause',END,'  if (known?.timer) clearTimeout(known.timer);\n  if (known) known.timer = null;\n  return known !== undefined;\n'),
 (LOOKS,'nobody hears that they still differed',END,'  if (known?.timer) clearTimeout(known.timer);\n  repeats.delete(contextGraphId);\n  return false;\n'),
 (LOOKS,'asks about the same list a little early','const ASK_AGAIN_MS = 10 * 60_000;','const ASK_AGAIN_MS = 9 * 60_000;'),
 (LOOKS,'asks about the same list a little late','const ASK_AGAIN_MS = 10 * 60_000;','const ASK_AGAIN_MS = 11 * 60_000;'),
 (LOOKS,'a look that does not ask puts the next question off',"  const last = asked.get(contextGraphId);\n","  const last = asked.get(contextGraphId);\n  asked.set(contextGraphId, now);\n"),
 (LOOKS,'a new list has to wait as well','  if (!changed && last','  if (last'),
 (LOOKS,'following again does not ask afresh',"  asked.delete(contextGraphId);\n",""),
 (WATCH,'following again reads nothing',BEGIN,'      if (last.has(contextGraphId) || '),
 (WATCH,'following again compares nothing',UNSEEN,''),
 (WATCH,'it compares without an accepted authority too',UNSEEN,'      if (unwatchedBefore) written.add(contextGraphId);\n'),
 (WATCH,'every decision reads again',BEGIN,'      if ('),
 (PROOF,'a member that is taken back is not told',TAKEN,"    await settleFormerMembers(store, contextGraphId, readmissions);\n"),
 (PROOF,'it is told before the store has it',TAKEN,"    markDirty(contextGraphId); await settleFormerMembers(store, contextGraphId, readmissions);\n"),
 (PROOF,'it is not told when the store fails after its write',TAKEN,"    await settleFormerMembers(store, contextGraphId, readmissions); markDirty(contextGraphId);\n"),
 (BASE,'nobody hears what a page tells',"settlePeerMetadata(this.store, admitted, (id) => this.contextGraphMetaProjection.markDirty(id));","settlePeerMetadata(this.store, admitted, () => {});"),
 (GRAPHS,'a repeated invitation is not told',BACK,""),
 (LIFE,'the own record always asks',OWN,"    });\n"),
 (LIFE,'the own record never asks',OWN,"    }, { reconcile: false });\n"),
 (LIFE,'the own record is no moment to look for changes any more',SEEN,""),
 (LIFE,'the own record does not ask for a graph that was left',"    const followed = (sub?.subscribed === true || sub?.coreHosted === true)\n      && this","    const followed = this"),
 (LIFE,'without a store the own record asks',"      if (options?.reconcile !== false) {\n","      if (true) {\n"),
 # With 10.2.8: the registration that the graph's own metadata names.
 (WATCH,'registration: what the metadata names is not compared',"    accessPolicy ?? null, onChainId ?? null, sorted(curators), meta.registrationStatus ?? null,\n",""),
 (WATCH,'registration: its number is not compared',"onChainId ?? null, ",""),
 (WATCH,'registration: its access is not compared',"    accessPolicy ?? null, onChainId","    onChainId"),
 (WATCH,'registration: its curators are not compared',"sorted(curators), ",""),
 (WATCH,'registration: its status is not compared',", meta.registrationStatus ?? null,\n",",\n"),
 (WATCH,'registration: its curators are compared in their order',"sorted(curators)","curators"),
]

# Of these files only the tests that this is about: the others take long.
NAMES={'member-readmission.integration.test.ts':'broke off halfway','member-readmission.test.ts':'is told'}
def run(stop=True,names_kept=2):
    bad=[]
    for t in T:
        try:
            r=subprocess.run(['npx','--no-install','vitest','run','--config',CONFIG,f'test/{t}']+(['-t',NAMES[t]] if t in NAMES else []),cwd='packages/agent',capture_output=True,text=True,stdin=subprocess.DEVNULL,timeout=400,env=dict(os.environ,NO_COLOR='1'))
            o=r.stdout+r.stderr; failed=r.returncode!=0
        except subprocess.TimeoutExpired: o='took more than 400 seconds'; failed=True
        names=re.findall(r'× (.{0,110})',o)
        why=[re.sub(r'\s+',' ',x)[:150] for x in re.findall(r'(?:AssertionError|Error): (.{0,160})',o)][:2]
        if failed or names or not re.search(r'Tests .*passed',o): bad.append((t[:34],names[:names_kept] or 'NO RESULT '+o[-300:].replace('\n',' '),why))
        if bad and stop: break
    return bad
for f,n,a,b in M: assert src[f].count(a)==1 and a!=b,(src[f].count(a),n)
part,parts=int(sys.argv[1]),int(sys.argv[2]); missed=[]
M=[m for m in M if re.search(os.environ.get('ONLY','.'),m[1])]
control=run(False); print('control',control,flush=True)
if control: sys.exit(1)
if part==0 and not os.environ.get('ONLY'):
    # The code before the correction.
    for f in FILES:
        subprocess.run(['git','show',f'{os.environ["QA_BEFORE"]}:{f}'],stdout=open(f,'w'),check=True)
    print('noticed  the code before',run(False,12),flush=True)
    for f in FILES: put(f,src[f])
for k,(f,n,a,b) in enumerate(M):
    if k%parts!=part: continue
    put(f,src[f].replace(a,b)); r=run()
    print(('noticed ' if r else 'MISSED  ')+n,r,flush=True)
    if not r: missed.append(n)
    put(f,src[f])
print('RESULT part',part,'missed',missed)
