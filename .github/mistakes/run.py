# Runs one test of packages/cli with a pause before the other node promises its list, as on a slow machine: old and corrected test, code before and after.
import subprocess,os,re,sys
F='packages/cli/test/quiet-private-graph-replays.test.ts'
if sys.argv[1]=='before': subprocess.run(['git','checkout',os.environ['QA_BEFORE'],'--','packages/agent/src'],check=True)
old=open(F,encoding='utf8').read()
A="""    const head = await node.curatorShares('1');
    node.peers.push(CURATOR_PEER);
"""
assert old.count(A)==1
LIMITS=[("toBeGreaterThanOrEqual(2), 10_000);\n    expect(node.row()).not","toBeGreaterThanOrEqual(2), 35_000);\n    expect(node.row()).not"),
 ("    node.applies(head);\n    await vi.waitFor(() => expect(node.row()).toMatchObject(READY), 10_000);","    node.applies(head);\n    await vi.waitFor(() => expect(node.row()).toMatchObject(READY), 35_000);")]
new=old
for a,b in LIMITS: assert new.count(a)==1,a; new=new.replace(a,b)
SPY="    await new Promise((resolve) => { setTimeout(resolve, 20); });\n    if (refusing"
assert old.count(SPY)==1
for name,text in (('old test',old),('corrected test',new)):
    for pause in (0,400,1500):
        for n in (1,2):
            t=text.replace(A,A.replace("    node.peers","    await seconds(%s);\n    console.log('[qa] promised', performance.now());\n    node.peers"%(pause/1000)))
            t=t.replace(SPY,"    console.log('[qa] asked', performance.now());\n"+SPY).replace("    node.applies(head);\n    await vi.waitFor(() => expect(node.row()).toMatchObject(READY), ","    node.applies(head);\n    console.log('[qa] applied', performance.now());\n    await vi.waitFor(() => expect(node.row()).toMatchObject(READY), ",1)
            open(F,'w',encoding='utf8').write(t)
            r=subprocess.run(['npx','--no-install','vitest','run','--config','../../.github/mistakes/src.config.mjs','test/quiet-private-graph-replays.test.ts','-t','keeps asking while a promised'],cwd='packages/cli',capture_output=True,text=True,stdin=subprocess.DEVNULL,timeout=400,env=dict(os.environ,NO_COLOR='1',CI='1'))
            o=r.stdout+r.stderr
            ev=[(m[1],float(m[2])) for m in re.finditer(r"\[qa\] (\w+) ([0-9.]+)",o)]; z=next((x for k,x in ev if k=='promised'),0)
            res='passes' if r.returncode==0 and '1 passed' in o else 'FAILS' if ' failed' in o else 'NO RESULT'
            print('RESULT',sys.argv[1],'|',name,'| pause',pause,'ms |',res,'|',' '.join(f'{k} {(x-z)/1000:+.2f}' for k,x in ev)[:220],flush=True)
            if res=='NO RESULT': print(o[-1800:],flush=True)
open(F,'w',encoding='utf8').write(old)
