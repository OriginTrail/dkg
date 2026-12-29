# tests.py PART PARTS: runs every PARTS-th line ("package file [name]") of files.txt, from the root of the repository.
import subprocess,os,re,sys
part,parts=int(sys.argv[1]),int(sys.argv[2])
CONFIG=os.path.abspath('.github/mistakes/src.config.mjs')
rows=[l.split(None,2) for l in open('.github/mistakes/files.txt',encoding='utf8') if l.strip()]
bad=0
for k,row in enumerate(rows):
    if k%parts!=part: continue
    package,file=row[0],row[1]
    # Helpers of the devnet suites have a config of their own and run from the root.
    config,cwd=(package+'/vitest.manifest.config.ts','.') if package.startswith('devnet/') else (CONFIG,package)
    if file=='TYPES':  # 'devnet TYPES': the type check of all devnet suites
        r=subprocess.run(['pnpm','typecheck:devnet:suites'],capture_output=True,text=True,stdin=subprocess.DEVNULL)
        errors=[l for l in (r.stdout+r.stderr).splitlines() if 'error TS' in l]
        print('RESULT','ok    ' if r.returncode==0 else 'FAILED','types of the devnet suites',len(errors),'errors',flush=True)
        for l in errors[:20]: print('RESULT   why:',l[:300],flush=True)
        bad+=r.returncode!=0; continue
    try:
        r=subprocess.run(['npx','--no-install','vitest','run','--config',config,file]+(['-t',row[2].strip()] if len(row)>2 else []),cwd=cwd,capture_output=True,text=True,stdin=subprocess.DEVNULL,timeout=900,env=dict(os.environ,NO_COLOR='1'))
        o=r.stdout+r.stderr; code=r.returncode
    except subprocess.TimeoutExpired: o,code='took more than 900 seconds',1
    counts=' '.join(re.sub(r'\s+',' ',x) for x in re.findall(r'^ *(?:Tests|Duration) .*$',o,re.M))
    print('RESULT','ok    ' if code==0 else 'FAILED',file,counts[:160],flush=True)
    for line in o.splitlines():
        if 'DEBUG ' in line: print('RESULT   '+line.strip()[:1500],flush=True)
    if code:
        bad+=1
        for name in re.findall(r'\u00d7 (.{0,200})',o)[:20]: print('RESULT   not ok:',name,flush=True)
        for why in re.findall(r'((?:AssertionError|Error|TypeError): .{0,300})',o)[:12]: print('RESULT   why:',why,flush=True)
        if not re.search(r'\u00d7 ',o): print('RESULT   end:',o[-1200:].replace('\n',' | '),flush=True)
sys.exit(1 if bad else 0)
