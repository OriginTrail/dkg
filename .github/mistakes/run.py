# Two tests of packages/cli/test/quiet-private-graph-replays.test.ts with a pause before the other node's list is there, as on a slow machine: `old` limits and `new` ones.
import subprocess,os,re,sys
F='packages/cli/test/quiet-private-graph-replays.test.ts'
text=open(F,encoding='utf8').read()
if sys.argv[1]=='old':
    for a,b in (("toBeGreaterThanOrEqual(2), NEXT_ROUND_MS","toBeGreaterThanOrEqual(2), 10_000"),("toMatchObject(READY), NEXT_ROUND_MS","toMatchObject(READY), 10_000"),("toBeGreaterThan(before), NEXT_ROUND_MS","toBeGreaterThan(before), 8_000")):
        assert text.count(a)==1,a; text=text.replace(a,b)
PUSH={"keeps asking while a promised":"    node.peers.push(CURATOR_PEER);\n    await vi.waitFor(() => expect(node.requests","asks a member again that does not":"    node.peers.push(CURATOR_PEER, OTHER_MEMBER_PEER);\n"}
for name,a in PUSH.items():
    assert text.count(a)==1,a
    for pause in (0,0.4,1.5,3):
        for n in (1,2):
            open(F,'w',encoding='utf8').write(text.replace(a,f"    await seconds({pause});\n"+a))
            r=subprocess.run(['npx','--no-install','vitest','run','--config','../../.github/mistakes/src.config.mjs','--testTimeout','120000','test/quiet-private-graph-replays.test.ts','-t',name],cwd='packages/cli',capture_output=True,text=True,stdin=subprocess.DEVNULL,timeout=400,env=dict(os.environ,NO_COLOR='1',CI='1'))
            o=r.stdout+r.stderr; s=re.search(r"Duration +([0-9.]+m?s)",o)
            res='passes' if r.returncode==0 and '1 passed' in o else 'FAILS' if ' failed' in o else 'NO RESULT'
            print('RESULT',sys.argv[1],'limits |',name,'| pause',pause,'s |',res,'|',s and s[1],flush=True)
            if res=='NO RESULT': print(o[-1800:],flush=True)
