# Deliberate mistakes in "ask again when the Oxigraph download fails for the moment", one at a time. From the root of the repository.
import subprocess,os,re,sys
F='packages/cli/src/daemon/oxigraph-binary.ts'
src=open(F,encoding='utf8').read()
PAUSE="    await sleep(pauseMs, undefined, { signal }).catch(() => { throw failure; });\n"
CANCEL="  await res.body?.cancel().catch(() => undefined);\n"
M=[
 ('one try only',"const pauseMs = retryPausesMs[tries];","const pauseMs = undefined as number | undefined;"),
 ('asks again for a missing file',"mayPass: res.status >= 500 || res.status === 429,","mayPass: true,"),
 ('does not ask again when it was too many requests',"res.status >= 500 || res.status === 429","res.status >= 500"),
 ('does not ask again when the server is busy',"res.status >= 500 || res.status === 429","res.status === 429"),
 ('does not ask again when the connection broke off',"    return { failure, mayPass: true };","    return { failure, mayPass: false };"),
 ('one try too many',"const pauseMs = retryPausesMs[tries];","const pauseMs = retryPausesMs[Math.max(0, tries - 1)];"),
 ('goes on for ever',"const pauseMs = retryPausesMs[tries];","const pauseMs = retryPausesMs[tries] ?? 1;"),
 ('waits longer than the timeout',"undefined, { signal }).catch","undefined).catch"),
 ('says that it waits, and does not',PAUSE,"    if (pauseMs > 60_000) await sleep(pauseMs, undefined, { signal });\n"),
 ('waits for the whole pause and then looks at the timeout',PAUSE,"    await sleep(pauseMs); if (signal.aborted) throw failure;\n"),
 ('a request without a timeout',"{ redirect: 'follow', signal }","{ redirect: 'follow' }"),
 ('names the timeout instead of the failure',PAUSE,"    await sleep(pauseMs, undefined, { signal });\n"),
 ('says nothing about it',"    log(`${failure instanceof Error","    void (`${failure instanceof Error"),
 ('a timeout of its own for each try',"    const answer = await requestBinary(url, fetchFrom, signal);\n","    signal = AbortSignal.timeout(1_000);\n    const answer = await requestBinary(url, fetchFrom, signal);\n"),
 ('does not ask again by default',"opts.retryPausesMs ?? [1_000, 5_000]","opts.retryPausesMs ?? []"),
 ('asks again only once by default',"opts.retryPausesMs ?? [1_000, 5_000]","opts.retryPausesMs ?? [1_000]"),
 ('asks a fourth time by default',"opts.retryPausesMs ?? [1_000, 5_000]","opts.retryPausesMs ?? [1_000, 5_000, 1_000]"),
 ('begins with the longer pause by default',"opts.retryPausesMs ?? [1_000, 5_000]","opts.retryPausesMs ?? [5_000, 1_000]"),
 ('leaves the page of a failure open',CANCEL,""),
 ('ends when that page cannot be given up',CANCEL,"  await res.body?.cancel(); await res.text();\n"),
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
