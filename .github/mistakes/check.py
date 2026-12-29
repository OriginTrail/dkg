# Compiles each package's listed test files on their own and prints the errors that lie in those files.
import collections,json,re,subprocess
by=collections.defaultdict(list)
for l in open('.github/mistakes/files.txt'):
    if l.strip(): p,f=l.split(); by[p].append(f)
for p,files in by.items():
    try: base=open(p+'/tsconfig.type-tests.json').read() and './tsconfig.type-tests.json'
    except OSError: base='./tsconfig.json'
    for f in files:
        json.dump({'extends':base,'compilerOptions':{'noEmit':True,'composite':False,'incremental':False,'declaration':False,'declarationMap':False,'rootDir':'../..','skipLibCheck':True},'files':[f],'include':[],'references':[]},open(p+'/tsconfig.claims.json','w'))
        r=subprocess.run(['npx','--no-install','tsc','-p','tsconfig.claims.json'],cwd=p,capture_output=True,text=True)
        L=[l for l in (r.stdout+r.stderr).split('\n') if 'error TS' in l]
        own=[l for l in L if l.startswith(f)]
        print('RESULT',p,f,base,'errors here',len(own),'elsewhere',len(L)-len(own),flush=True)
        for l in own[:12]: print('RESULT    ',l[:260],flush=True)
        for l in [l for l in L if not l.startswith(f)][:3]: print('RESULT     elsewhere:',l[:200],flush=True)
