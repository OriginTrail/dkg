# run.py PART PARTS: the test files of files.txt ("package file") that fall to this part, one vitest run per package.
import subprocess,os,re,sys,collections
part,parts=int(sys.argv[1]),int(sys.argv[2])
CONFIG=os.path.abspath('.github/mistakes/src.config.mjs')
rows=[l.split() for l in open('.github/mistakes/files.txt',encoding='utf8') if l.strip()]
mine=collections.defaultdict(list)
for k,(package,file) in enumerate(rows):
    if k%parts==part: mine[package].append(file)
open('/tmp/hollow.txt','a').close()
for package,files in mine.items():
    for at in range(0,len(files),40):
        chunk=files[at:at+40]
        try:
            r=subprocess.run(['npx','--no-install','vitest','run','--config',CONFIG,*chunk],cwd=package,capture_output=True,text=True,stdin=subprocess.DEVNULL,timeout=1200)
            o=r.stdout+r.stderr
        except subprocess.TimeoutExpired: o='took more than 1200 seconds'
        print('RESULT',package,at,len(chunk),' '.join(re.sub(r'\s+',' ',x) for x in re.findall(r'^ *(?:Test Files|Tests|Duration) .*$',re.sub(r'\x1b\[[0-9;]*m','',o),re.M))[:260],flush=True)
for line in sorted(set(open('/tmp/hollow.txt',encoding='utf8',errors='replace').read().splitlines())): print(line[:600],flush=True)
