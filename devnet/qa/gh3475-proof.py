import json,subprocess,hashlib,os,sys
W=sys.argv[1]; D='test-policy/incidents/evidence/GH-3475'; T=sys.argv[2]
sha=lambda b: hashlib.sha256(b).hexdigest()
rd=lambda f: open(f'{W}/{f}','rb').read()
def wj(f,o): open(f'{W}/{f}','w').write(json.dumps(o,indent=2,ensure_ascii=True)+'\n')
rec=json.loads(rd(f'{D}/receipt.json')); src=rec['production']['file']; orig=rd(src).decode()
assert orig.count(rec['mutation']['old'])==1
assert sha(rd(rec['test']['file']))==rec['test']['sha256']
for side in ('red','green'):
    old=json.loads(rd(f'{D}/{side}.json')); raw=f'{T}/{side}-raw.json'
    if os.path.exists(raw): os.remove(raw)
    cmd=[c.replace('<report>',raw) for c in old['command']]
    try:
        if side=='red': open(f'{W}/{src}','w').write(orig.replace(rec['mutation']['old'],rec['mutation']['new']))
        code=subprocess.run(cmd,cwd=W,capture_output=True).returncode
    finally: open(f'{W}/{src}','w').write(orig)
    b=open(raw,'rb').read(); rep=json.loads(b.decode().replace(W,'<checkout>'))
    wj(f'{D}/{side}-report.json',rep)
    sel=[a for r in rep['testResults'] for a in r['assertionResults'] if a['fullName']==rec['test']['fullName']]
    assert len(sel)==1; print(side,code,sel[0]['status'],sel[0]['failureMessages'][:1])
    old.update(exitCode=code,rawReportSha256=sha(b),assertions=sel); old['retainedReport']['sha256']=sha(rd(f'{D}/{side}-report.json'))
    wj(f'{D}/{side}.json',old); rec[side]['sha256']=sha(rd(f'{D}/{side}.json'))
rec['sourceCommit']=os.environ['SOURCE_COMMIT']; rec['production']['sha256']=sha(rd(src))
prev=sha(rd(f'{D}/receipt.json')); wj(f'{D}/receipt.json',rec); new=sha(rd(f'{D}/receipt.json'))
r=f'{W}/test-policy/incidents/release-10.0.26.json'; s=open(r).read(); assert s.count(prev)==1; open(r,'w').write(s.replace(prev,new))
