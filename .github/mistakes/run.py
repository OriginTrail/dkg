# Deliberate mistakes in "ask again when the Oxigraph download fails for the moment", one at a time. From the root of the repository.
import subprocess,os,re,sys
F='packages/cli/src/daemon/oxigraph-binary.ts'
src=open(F,encoding='utf8').read()
PAUSE="      await sleep(pauseMs, undefined, { signal }).catch(() => { throw failure; });\n"
M=[
 ('one try only',"const pauseMs = retryPausesMs[tries];","const pauseMs = undefined as number | undefined;"),
 ('asks again for a missing file',"mayPass = res.status >= 500 || res.status === 429;","mayPass = true;"),
 ('does not ask again when it was too many requests',"res.status >= 500 || res.status === 429","res.status >= 500"),
 ('does not ask again when the server is busy',"res.status >= 500 || res.status === 429","res.status === 429"),
 ('does not ask again when the connection broke off',"      if (!mayPass || pauseMs","      if (!(failure instanceof Error && failure.message.startsWith('Failed')) || !mayPass || pauseMs"),
 ('one try too many',"const pauseMs = retryPausesMs[tries];","const pauseMs = retryPausesMs[Math.max(0, tries - 1)];"),
 ('goes on for ever',"const pauseMs = retryPausesMs[tries];","const pauseMs = retryPausesMs[tries] ?? 1;"),
 ('waits longer than the timeout',"undefined, { signal }).catch","undefined).catch"),
 ('names the timeout instead of the failure',PAUSE,"      await sleep(pauseMs, undefined, { signal });\n"),
 ('says nothing about it',"      log(`${failure instanceof Error","      void (`${failure instanceof Error"),
]
def run():
    try:
        r=subprocess.run(['npx','--no-install','vitest','run','--config','../../.github/mistakes/src.config.mjs','test/oxigraph-binary.test.ts'],cwd='packages/cli',capture_output=True,text=True,stdin=subprocess.DEVNULL,timeout=200,env={**os.environ,'NO_COLOR':'1','FORCE_COLOR':'0'})
        o=r.stdout+r.stderr
    except subprocess.TimeoutExpired: return ['took more than 200 seconds']
    names=re.findall(r'× (.{0,110})',o)
    if r.returncode==0 and re.search(r'Tests .*passed',o): return []
    return names[:3] or ['NO RESULT '+o[-600:].replace('\n',' ')]
for n,a,b in M: assert src.count(a)==1 and a!=b,(src.count(a),n)
control=run(); print('control',control,flush=True)
if control: sys.exit(1)
missed=[]
for n,a,b in M:
    open(F,'w',encoding='utf8').write(src.replace(a,b)); r=run()
    print(('noticed ' if r else 'MISSED  ')+n,r,flush=True)
    if not r: missed.append(n)
open(F,'w',encoding='utf8').write(src)
print('RESULT missed',missed)
