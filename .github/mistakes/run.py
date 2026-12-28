# Deliberate mistakes in the rounds of new assets (#4550), one at a time, each against the tests written for it.
# run.py PART PARTS, from the root of the repository.
import subprocess,os,re,sys
A='packages/agent/src/'
N=A+'internal/vm-recovery-new-assets.ts'; P=A+'vm-recovery-rotation-policy.ts'; H=A+'dkg-agent-swm-host.ts'
D=A+'vm-reconcile-dispatcher.ts'; S=A+'dkg-agent-vm-reconcile-scheduling.ts'; R=A+'chain-reconciler.ts'
NA='test/vm-recovery-new-assets.test.ts'; NP='test/vm-reconcile-new-asset-passes.test.ts'; SP='test/vm-reconcile-self-prime-budget.test.ts'
CONFIG=os.path.abspath('.github/mistakes/src.config.mjs')
def run(files):
    bad=[]
    for f in files:
        try:
            r=subprocess.run(['npx','--no-install','vitest','run','--config',CONFIG,f],cwd='packages/agent',capture_output=True,text=True,stdin=subprocess.DEVNULL,timeout=400,env=dict(os.environ,NO_COLOR='1'))
            o=r.stdout+r.stderr
        except subprocess.TimeoutExpired: o='took more than 400 seconds'
        bad+=re.findall(r'× (.{0,90})',o)
        if not re.search(r'Tests .*passed',o) and not bad: bad.append('NO RESULT '+o[-300:].replace('\n',' '))
        if bad: break
    return bad
M=[
 (N,"VM_NEW_ASSET_MS = 10 * 60_000;","VM_NEW_ASSET_MS = 20 * 60_000;",[NA],"new for twenty minutes"),
 (N,"VM_NEW_ASSET_PAUSE_MS = 10_000;","VM_NEW_ASSET_PAUSE_MS = 20_000;",[NA],"first pause twice as long"),
 (N,"PAUSE_GRID_MS = 5_000;","PAUSE_GRID_MS = 1;",[NA],"no grid"),
 (N,"MAX_VERSIONS = 8;","MAX_VERSIONS = 80;",[NA],"remembers more versions"),
 (N,"MAX_VERSIONS = 8;","MAX_VERSIONS = 7;",[NA],"remembers fewer versions"),
 (N,"reported === undefined ? known : ","reported === undefined ? undefined : ",[NA],"registration handled twice is news"),
 (N,"known?.reported === reported || ","",[NA],"update handled twice is news"),
 (N," || known?.met.includes(reported)) return [];",") return [];",[NA],"event of a version that a fetch met is news"),
 (N,"    if (reported !== undefined && slots.length === 0) return [];\n","",[NA],"update of an asset that is not missing is remembered"),
 (N,"{ since: this.options.now(), reported }","{ since: this.options.now() }",[NA],"reported version not remembered"),
 (N,"{ since: this.options.now(), reported }","{ reported }",[NA],"news keep their old time"),
 (N,"    if (met.includes(versions[1]!)) return false;\n","",[NA],"disputed versions without end"),
 (N,"{ since: this.options.now(), met: [...met.filter","{ met: [...met.filter",[NA],"a version met in a fetch waits"),
 (N,"...met.filter((root) => !versions.includes(root)), ...versions","...versions",[NA],"forgets earlier versions"),
 (N,"const versions = [askedFor.toLowerCase(), named.toLowerCase()];","const versions = [askedFor, named];",[NA],"case of a version counts"),
 (N,"const versions = [askedFor.toLowerCase(), named.toLowerCase()];","const versions = [named.toLowerCase(), named.toLowerCase()];",[NA],"asked version not remembered"),
 (N,"rounds.since === this.newSince(asset.kaId) && ","this.newSince(asset.kaId) !== undefined && ",[NA],"another version waits for the round of the last"),
 (N,"rounds.since === this.newSince(asset.kaId) && ","",[NA],"waits beyond the ten minutes"),
 (N," && rounds.nextAt > this.options.now();"," && rounds.nextAt >= this.options.now();",[NA],"waits a moment longer than the timer"),
 (N,"return asset === undefined || ","return asset !== undefined && (",[],"(syntax, skip)"),
 (N,"return kaId === undefined || this.newSince(kaId) === undefined || this.waits({ ...slot, kaId });","return kaId === undefined || this.waits({ ...slot, kaId });",[NA],"a pass for new assets takes older ones"),
 (N,"return kaId === undefined || this.newSince(kaId) === undefined || this.waits({ ...slot, kaId });","return kaId === undefined || this.newSince(kaId) === undefined;",[NA],"a pass for new assets takes waiting ones"),
 (N,"return kaId === undefined || this.newSince(kaId) === undefined || this.waits({ ...slot, kaId });","return kaId !== undefined && (this.newSince(kaId) === undefined || this.waits({ ...slot, kaId }));",[NA],"a pass for new assets looks at unknown positions"),
 (N,"    if (!this.waits(asset)) this.nextRoundAt(","    this.nextRoundAt(",[NA],"counts a round twice"),
 (N,"this.remember(asset.kaId, { met: [...met, version] });","this.remember(asset.kaId, { since: this.options.now(), met: [...met, version] });",[NA],"a round renews the ten minutes"),
 (N,"    if (!met.includes(version)) this.remember(asset.kaId, { met: [...met, version] });\n","",[NA],"version of a round not remembered"),
 (N,"before?.since === since ? before.done + 1 : 1","(before?.done ?? 0) + 1",[NA],"another version goes on with the long pauses"),
 (N,"* 2 ** (done - 1)","",[NA],"pauses do not grow"),
 (N,"Math.min(Math.round(pauseEnds / PAUSE_GRID_MS) * PAUSE_GRID_MS, then)","Math.round(pauseEnds / PAUSE_GRID_MS) * PAUSE_GRID_MS",[NA],"later than an older asset"),
 (N,"wakes: nextAt < since + VM_NEW_ASSET_MS","wakes: true",[NA],"wakes after the ten minutes"),
 (N,"    }, this.options.maxEntries);\n    this.arm();\n    return nextAt;","    }, this.options.maxEntries);\n    return nextAt;",[NA],"no timer"),
 (N,"    this.missing.delete(keyOf(slot));\n    if (this.rounds.delete(keyOf(slot))) this.arm();","    this.missing.delete(keyOf(slot));",[NA],"wakes for an asset that is there"),
 (N,"    this.missing.delete(keyOf(slot));\n    if (this.rounds","    if (this.rounds",[NA],"still missing although it is there"),
 (N,"if (rounds.localCgId === localCgId) this.rounds.delete(key);\n    this.arm();","if (rounds.localCgId === localCgId) this.rounds.delete(key);",[NA],"timer of a graph that was left stays"),
 (N,"if (rounds.localCgId === localCgId) this.rounds.delete(key);","this.rounds.delete(key);",[NA],"leaving one graph forgets all"),
 (N,"    this.rounds.clear();\n    this.arm();","    this.rounds.clear();",[NA],"timer stays after closing"),
 (N,"      if (!rounds.wakes || rounds.nextAt > now) continue;","      if (!rounds.wakes) continue;",[NA],"wakes for everything at the first pause"),
 (N,"    this.arm();\n    for (const localCgId of graphs)","    for (const localCgId of graphs)",[NA],"timer not set again after it rang"),
 (N,"met: met.slice(-MAX_VERSIONS)","met",[NA],"versions without a bound"),
 (P,"targets.filter((target) => !this.newAssets.waits(target));","[...targets];",[NA],"asked between its rounds"),
 (P,"this.newAssets.waits(target) ? this.current(target) ?? [] : []","[]",[NA],"log does not name what waits"),
 (P,"    this.newAssets.forget(slot);\n    this.forget(slot);","    this.forget(slot);",[NA],"arrival not noted"),
 (P,"      this.missing?.forget(slot);\n      const record = this.records.get(this.slotKey(slot));","      const record = this.records.get(this.slotKey(slot));",[NA],"a late event leaves it in turns"),
 (P,"      if (updatedTo !== undefined || !halfway) this.forgetSlot(this.slotKey(slot));\n","",[NA],"record of before the event stays"),
 (P,"const halfway = record?.phase === 'collecting' && record.nextRetryAt === 0;","const halfway = false && record;",[NA],"event: starts over in the middle of a round"),
 (P,"if (updatedTo !== undefined || !halfway)","if (updatedTo !== undefined)",[NA],"event: never starts over at a registration"),
 (P,"if (updatedTo !== undefined || !halfway)","if (!halfway)",[NA],"event: goes on also with another version"),
 (P,"record?.phase === 'collecting' && record.nextRetryAt === 0","record?.phase === 'collecting'",[NA],"event: takes a pause for the middle of a round"),
 (P,"record?.phase === 'collecting' && record.nextRetryAt === 0","record?.nextRetryAt === 0 || record?.phase === 'backoff'",[NA],"event: takes a rest for the middle of a round"),
 (P,"      if (updatedTo !== undefined) this.newAssets.onDue?.(slot.localCgId);\n","",[NA],"update sets off no pass"),
 (P,"      if (updatedTo !== undefined) this.newAssets","      this.newAssets",[NA],"(may be equal) registration sets off a second pass"),
 (P,"target.ual !== named.ual || !this","!this",[NA],"another asset at the position counts as a version"),
 (P,"    this.wake(target.ual);\n    return true;","    return true;",[NA],"another version stays in turns"),
 (P,"    this.newAssets.forgetGraph(localCgId);\n","",[NA],"graph left, not passed on"),
 (P,"    this.missing?.clear();\n    this.newAssets.clear();","    this.missing?.clear();",[NA],"closing not passed on"),
 (P,"record.nextRetryAt = this.newAssets.nextRoundAt(target, this.options.now() + this.retryPauseMs(slotKey, record, record.failures));","record.nextRetryAt = this.options.now() + this.retryPauseMs(slotKey, record, record.failures);",[NA],"(may be equal) ordinary pause after a full round"),
 (P,"record.nextRetryAt = this.newAssets.nextRoundAt(target, this.options.now() + (","record.nextRetryAt = ((_t: unknown, at: number) => at)(target, this.options.now() + (",[NA],"(may be equal) ordinary pause with an unknown curator"),
 (H,"      this.vmReconcileRotationPolicy.noteEvent(kaId.toString());\n","",[NA],"registration not noted"),
 (H,"    this.vmReconcileRotationPolicy.noteEvent(kaId.toString(), eventRoot);\n","",[NA],"update not noted"),
 (H,"(localCgId) => { this.requestVmReconcilePassForNewAsset(localCgId); }","() => undefined",[NA],"timer asks for no pass"),
 (H,"      if (source === 'new-asset') restartScan(workingCursor);\n","",[NA],"new asset looked for from the scan on"),
 (H,"if (source !== 'new-asset') adoptScan(target.cursor, workingCursor);","adoptScan(target.cursor, workingCursor);",[NA],"moves the scan of the others"),
 (H,"newAssetsOnly: source === 'new-asset',","newAssetsOnly: false,",[NA],"takes older ones along"),
 (H,"if ((source !== 'new-asset' || result.recoveryAttempted === true)\n          && this.","if (result.recoveryAttempted === true\n          && this.",[NA],"follow: lost when the own pass asked nobody"),
 (H,"if ((source !== 'new-asset' || result.recoveryAttempted === true)\n          && this.","if (this.",[NA],"follow: goes on although nobody was asked"),
 (H,"if ((source !== 'new-asset' || result.recoveryAttempted === true)","if ((source !== 'new-asset')",[NA],"follow: the round's passes stop early"),
 (H,"if ((source !== 'new-asset' || result.recoveryAttempted === true)","if ((source === 'new-asset')",[NA],"follow: the event's passes stop early"),
 (H,"isDue(localCgId)) goOn('new-asset');","isDue(localCgId)) goOn('live');",[NA],"follow: with the older ones"),
 (H,"isDue(localCgId)) goOn('new-asset');","isDue(localCgId)) this.vmReconcileScheduling?.continueLive(localCgId, 'live');",[NA],"follow: at once and with the older ones"),
 (H,"goOn(source === 'new-asset' ? 'new-asset' : 'live');","goOn('live');",[NA],"follow: a round goes on with the older ones"),
 (H,"goOn(source === 'new-asset' ? 'new-asset' : 'live');","goOn('new-asset');",[NA],"follow: the scan goes on with new ones only"),
 (N,"if (asset.localCgId === localCgId && this.newSince","if (this.newSince",[NA],"due: in any graph"),
 (N,"asset.localCgId === localCgId && this.newSince(asset.kaId) !== undefined && !this.waits(asset)","asset.localCgId === localCgId && !this.waits(asset)",[NA],"due: older ones too"),
 (N,"this.newSince(asset.kaId) !== undefined && !this.waits(asset)) return true;","this.newSince(asset.kaId) !== undefined) return true;",[NA],"due: also between two rounds"),
 (N,"(this.missing.get(keyOf(slot)) ?? this.rounds.get(keyOf(slot)))?.kaId","this.missing.get(keyOf(slot))?.kaId",[NA],"due: forgotten when many older ones are missing"),
 (H,"target.kind === 'subscription' && source !== 'new-asset') {\n          try","target.kind === 'subscription') {\n          try",[NA],"does the upkeep"),
 (H,"if (isTargetCurrent() && target.kind === 'subscription' && source !== 'new-asset') {","if (isTargetCurrent() && target.kind === 'subscription') {",[NA],"speaks for the sweep"),
 (H,"        currentTargets.filter(({ ordinal }) => newOrdinals.has(ordinal)), observedCandidatePeerIds);","        currentTargets, observedCandidatePeerIds);",[NA],"older ones do not wait for the cooldown"),
 (H,"find(({ ordinal }) => !newOrdinals.has(ordinal) && !suppressedOrdinals.has(ordinal))?.ordinal;","find(() => false)?.ordinal;",[NA],"held back ones not reported"),
 (H,"!newOrdinals.has(ordinal) && !suppressedOrdinals.has(ordinal)","!suppressedOrdinals.has(ordinal)",[NA],"new ones count as held back"),
 (H,"!newOrdinals.has(ordinal) && !suppressedOrdinals.has(ordinal)","!newOrdinals.has(ordinal)",[NA],"resting ones count as held back"),
 (H,"newerVersionToAsk.has(entry) || hasPeerLeftToAsk(entry);","hasPeerLeftToAsk(entry);",[NA],"newer version waits"),
 (H,"        this.vmReconcileRotationPolicy.newAssets.endRound(target);\n","",[NA],"a round that broke off has no end"),
 (H," && !arrived(ordinal) && !comesNext"," && !comesNext",[NA],"one that arrived waits for a round"),
 (H,"!arrived(ordinal) && !comesNext && ","!arrived(ordinal) && ",[NA],"one that was not asked for yet waits"),
 (H,"!comesNext && !goesOnAtOnce(entry)) {","!comesNext) {",[NA],"round ends after the first peer"),
 (H,"attemptedOrdinals.size > 0 && !attemptedOrdinals.has(ordinal);","!attemptedOrdinals.has(ordinal);",[NA],"nobody to ask, no pause"),
 (H,"eligible.filter(({ target }) => !newOrdinals.has(target.ordinal));","eligible;",[NA],"new ones renew the cooldown"),
 (D,"  return queued === 'manual' || joining === 'manual' ? 'manual' : 'live';","  return queued === 'manual' ? 'manual' : 'live';",[NP],"manual joining a queued pass"),
 (D,"  return queued === 'manual' || joining === 'manual' ? 'manual' : 'live';","  return queued;",[NP],"queued origin wins"),
 (D,"  if (queued === joining) return queued;\n","",[NP],"two for new assets make an ordinary one"),
 (D,"            && trailing.source !== 'manual'","            && trailing.source === 'live'",[NP],"queued one runs after a failure"),
 (D,"if (source !== 'periodic' && source !== 'new-asset') this.deferredSweeps","if (source !== 'periodic') this.deferredSweeps",[NP],"brings the sweep back"),
 (D,"this.tryDispatchLive(key, source);","this.tryDispatchLive(key);",[NP],"origin lost at the queue"),
 (D,"return this.dispatcher.nudgeLive(key, source) !== undefined;","return this.dispatcher.nudgeLive(key) !== undefined;",[NP],"origin lost at the scheduler"),
 (S,"scheduling.continueLive(contextGraphId, 'new-asset')","scheduling.triggerLive(contextGraphId)",[SP],"counts as news of the graph"),
 (N,"    if (since === undefined) return then;\n","",[NA],"an older asset has rounds too"),
 (H,"        // Sizing outlived the captured holder proof; the next slice must probe.\n        holderProofRanOut = true;\n        break;","        return { outcomes, attemptedOrdinals: [...attemptedOrdinals], continuationOrdinal: target.ordinal, hasImmediateRecoveryWork: true, cooldownOnly: false };",[NA],"gives up without a pause"),
 (H,"holderProofRanOut || eligible.some(goesOnAtOnce)","eligible.some(goesOnAtOnce)",['test/vm-recovery-core-transport-preference.test.ts'],"gives up without saying that work is left"),
 (R,"{ kind: 'not-attempted', continuationOrdinal: heldBackOrdinal ?? continuationOrdinal }","{ kind: 'not-attempted', continuationOrdinal }",[NP],"R held back ones lost with nobody to ask"),
 (R,"{ kind: 'ordinal-continuation', continuationOrdinal: heldBackOrdinal ?? continuationOrdinal }","{ kind: 'ordinal-continuation', continuationOrdinal }",[NP],"R held back ones lost while a new one is left"),
 (R,"{ kind: 'provider-continuation', continuationOrdinal: heldBackOrdinal }","{ kind: 'provider-continuation' }",[NP],"R held back ones lost while a peer is left"),
 (R,"{ kind: 'exhausted', continuationOrdinal: heldBackOrdinal }","{ kind: 'exhausted' }",[NP],"R held back ones lost after a full round"),
 (R,"recovery.continuationOrdinal !== undefined && recovery.kind !== 'not-attempted'","recovery.continuationOrdinal !== undefined",[NP],"R scan stays although nobody could be asked"),
 (R,"recovery.continuationOrdinal !== undefined && recovery.kind !== 'not-attempted'","recovery.continuationOrdinal !== undefined && (recovery.kind === 'ordinal-continuation' || recovery.kind === 'cooldown')",[NP],"R scan moves past held back ones"),
]
part,parts=int(sys.argv[1]),int(sys.argv[2])
wrong=0
for f in (NA,NP,SP,'test/vm-recovery-core-transport-preference.test.ts'):
    r=run([f]); print('without a mistake',f,'FAILS '+r[0] if r else 'passes',flush=True); wrong+=bool(r)
mine=[m for m in M if m[3]][part::parts]
for f,a,b,tests,name in mine:
    s=open(f,encoding='utf8').read()
    if s.count(a)!=1: print('NOT APPLIED |',name,'|',s.count(a),flush=True); wrong+=1; continue
    try:
        open(f,'w',encoding='utf8').write(s.replace(a,b)); r=run(tests)
    finally: open(f,'w',encoding='utf8').write(s)
    wrong+=not r
    print('noticed     |' if r else 'NOT NOTICED |',name,'|',len(r),'|',(r[0][:160] if r else ''),flush=True)
print('done',len(mine)); sys.exit(1 if wrong else 0)
