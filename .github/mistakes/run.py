# Deliberate mistakes in the second look at a share's claim (#4565), one at a time.
# run.py PART PARTS, from the root of the repository.
import subprocess,os,re,sys
FILES=['packages/publisher/src/assertion-promote-evidence.ts']
src=open(FILES[0],encoding='utf8').read()
def put(text): open(FILES[0],'w',encoding='utf8').write(text)
CONFIG=os.path.abspath('.github/mistakes/src.config.mjs')
T=['promote-claim-readback']
P="[10, 100, 500]"; WAIT="    await sleep(pauseMs);\n"; IF="if (claim.outcome !== 'inconclusive') break;"
M=[
 ('never looks again',P,'[]'),
 ('looks again once only',P,'[10]'),
 ('looks once more than said',P,'[10, 100, 500, 500]'),
 ('looks again without a pause',WAIT,''),
 ('does not wait for the pause',WAIT,'    void sleep(pauseMs);\n'),
 ('looks again after every refusal',IF,"if (claim.outcome === 'match') break;"),
 ('looks again although the claim is complete',IF,"if (claim.outcome !== 'inconclusive' && claim.outcome !== 'match') break;"),
 ('takes an incomplete claim at the end',"if (outcome === 'match') return;","if (outcome === 'match' || outcome === 'inconclusive') return;"),
 ('keeps the first answer','    claim = await look();\n  }','    await look();\n  }'),
 ('compares the values the wrong way round','function compareClaim(ids: QueryResult, intents: QueryResult,','function compareClaim(intents: QueryResult, ids: QueryResult,'),
 ('withdraws a damaged claim',"withdraw: outcome !== 'corrupt'","withdraw: true"),
 ('a damaged ID is incomplete',"id === 'malformed' || intent === 'malformed' ? 'corrupt'","intent === 'malformed' ? 'corrupt'"),
 ('a damaged intent is incomplete',"id === 'malformed' || intent === 'malformed' ? 'corrupt'","id === 'malformed' ? 'corrupt'"),
 ('another ID is incomplete',"id === 'different' || intent === 'different' ||","intent === 'different' ||"),
 ('another intent is incomplete',"id === 'different' || intent === 'different' ||","id === 'different' ||"),
 ('a second ID is incomplete',"id === 'multiple' || intent === 'multiple' ?","intent === 'multiple' ?"),
 ('a second intent is incomplete',"id === 'multiple' || intent === 'multiple' ?","id === 'multiple' ?"),
]

def run(stop=True):
    bad=[]
    for t in T:
        try:
            r=subprocess.run(['npx','--no-install','vitest','run','--config',CONFIG,f'test/{t}.test.ts'],cwd='packages/publisher',capture_output=True,text=True,stdin=subprocess.DEVNULL,timeout=400,env=dict(os.environ,NO_COLOR='1'))
            o=r.stdout+r.stderr
        except subprocess.TimeoutExpired: o='took more than 400 seconds'
        names=re.findall(r'× (.{0,80})',o)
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
