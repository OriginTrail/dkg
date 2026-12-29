# Deliberate mistakes in "read and send a large asset in pages of one answer each", one at a time.
# run.py PART PARTS, from the root of the repository.
import subprocess,os,re,sys
BOUNDED,VERIFIER='packages/storage/src/bounded-rdf.ts','packages/agent/src/exact-graph-content-verifier.ts'
READER,SESSION='packages/agent/src/sync/responder/exact-page-reader.ts','packages/agent/src/sync/responder/exact-data-session.ts'
FILES=[BOUNDED,VERIFIER,READER,SESSION]
src={f:open(f,encoding='utf8').read() for f in FILES}
def put(f,text): open(f,'w',encoding='utf8').write(text)
CONFIG=os.path.abspath('.github/mistakes/src.config.mjs')
STORE=[('storage','bounded-rdf'),('storage','exact-graph-single-read'),('agent','exact-graph-content-export')]
SEND=[('agent',t) for t in ['sync-exact-page-reader','sync-exact-data-session','sync-exact-serving-recovery','sync-exact-plan-session','sync-exact-gzip-export','exact-asset-wire-parse']]
LARGEST='const largestPage = largeAnswers ? EXACT_GRAPH_EXPORT_MAX_ROWS : DEFAULT_EXACT_GRAPH_PAGE_SIZE;'
SMALLER='pageLimit <= DEFAULT_EXACT_GRAPH_PAGE_SIZE || !isStoreResponseTooLargeError(error)) throw'
HALF='pageSize = Math.max(DEFAULT_EXACT_GRAPH_PAGE_SIZE, Math.floor(pageLimit / 2));'
ASK='!supportsBoundedExactGraphExport(store) && options.askSizeFirst\n'
FIRST='''  const quads = largeAnswers ? await readExactGraphInOneAnswer(store, graph, options) : null;
  return quads ?? readExactGraphPagedInternal(store, graph, options, largeAnswers);'''
OWN='''supportsBoundedExactGraphExport(store)
    ? undefined : await askGraphSize(store, assertSafeIri(graphIri), { queryOptions })'''
MOST='Math.min(this.rowsThatFit, limit - rows.length, await this.source.mostRowsPerRead(next, request.signal))'
TOO='if (!(error instanceof StoreResponseTooLargeError) || pageRows <= 1) throw error;'
FIT='this.rowsThatFit = Math.floor(pageRows / 2);'
GROW='      if ((bytes - bytesBefore) * 4 <= maxResponseBytes) this.rowsThatFit *= 2;\n'
REST='      if (end - offset <= SYNC_REQUEST_SAFE_PAGE_SIZE) return end - offset;\n'
KNOWN='if (this.known?.graph !== graph) {'
RETURN='return this.known.mayReadLargeAnswers ? end - offset : SYNC_REQUEST_SAFE_PAGE_SIZE;'
QUESTION="{ priority: 'background', source: 'sync.responder.readExactGraphSize', signal }"
M=[
 # Reading back.
 (BOUNDED,'pages stay at 256 rows',LARGEST,'const largestPage = DEFAULT_EXACT_GRAPH_PAGE_SIZE;'),
 (BOUNDED,'large pages for every store',LARGEST,'const largestPage = EXACT_GRAPH_EXPORT_MAX_ROWS;'),
 (BOUNDED,'the page size of the caller is ignored',"positiveSafeInteger(options.pageSize ?? largestPage, 'pageSize')",'largestPage'),
 (BOUNDED,'the page size of the caller has no limit',"Math.min(positiveSafeInteger(options.pageSize ?? largestPage, 'pageSize'), largestPage)","positiveSafeInteger(options.pageSize ?? largestPage, 'pageSize')"),
 (BOUNDED,'a page that is too large is not asked again',SMALLER,'true) throw'),
 (BOUNDED,'any error is taken for a page that is too large',SMALLER,'pageLimit <= DEFAULT_EXACT_GRAPH_PAGE_SIZE) throw'),
 (BOUNDED,'less than 256 rows are asked for',SMALLER,'pageLimit <= 1 || !isStoreResponseTooLargeError(error)) throw'),
 (BOUNDED,'the smaller page has no lower limit',HALF,'pageSize = Math.floor(pageLimit / 2);'),
 (BOUNDED,'the place moves on without rows',HALF,HALF+' offset += pageLimit;'),
 (BOUNDED,'a large page may have the larger answer','maxResponseBytes: Math.min(maxPageResponseBytes, EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES)','maxResponseBytes: maxPageResponseBytes'),
 (BOUNDED,'a small page has the smaller answer','pageLimit <= DEFAULT_EXACT_GRAPH_PAGE_SIZE ? boundedQueryOptions : {','false ? boundedQueryOptions : {'),
 (BOUNDED,'the size is never asked for',ASK,'false\n'),
 (BOUNDED,'every store is asked for the size',ASK,'options.askSizeFirst\n'),
 (BOUNDED,'the size is asked for without the option',ASK,'!supportsBoundedExactGraphExport(store)\n'),
 (BOUNDED,'the number of characters does not count','size.rows < Infinity && size.characters <= EXACT_GRAPH_EXPORT_MAX_RESPONSE_BYTES','size.rows < Infinity'),
 (BOUNDED,'an answer without a number of rows counts','size.rows < Infinity && size.characters','size.characters'),
 (BOUNDED,'a missing number is zero','digits === undefined ? Infinity : Number(digits)','digits === undefined ? 0 : Number(digits)'),
 (BOUNDED,'the pages after the one answer are small',FIRST,FIRST.replace('options, largeAnswers)','options, false)')),
 (BOUNDED,'always pages, never one answer',FIRST,'  return readExactGraphPagedInternal(store, graph, options, largeAnswers);'),
 (BOUNDED,'one answer without the last count','  await verifyExactGraphCount(store, graph, expectedQuadCount, maxQuadCount, exactGraphCountOptions(options));\n  return payload.quads;','  return payload.quads;'),
 (BOUNDED,'a caller with its own pages: every store is asked',OWN,'await askGraphSize(store, assertSafeIri(graphIri), { queryOptions })'),
 (BOUNDED,'a caller with its own pages: any name goes into the question',OWN,OWN.replace('assertSafeIri(graphIri)','graphIri')),
 (BOUNDED,'a caller with its own pages: the options are lost',OWN,OWN.replace('{ queryOptions }','{}')),
 (VERIFIER,'the check of a published asset does not ask for the size','askSizeFirst: true','askSizeFirst: false'),
 # Sending.
 (READER,'64 rows at a time, as before',MOST,'Math.min(this.rowsThatFit, limit - rows.length, 64)'),
 (READER,'more rows than one read may have',MOST,'Math.min(this.rowsThatFit, limit - rows.length)'),
 (READER,'more rows than the page needs',MOST,'Math.min(this.rowsThatFit, await this.source.mostRowsPerRead(next, request.signal))'),
 (READER,'asked for the start of the page',MOST,MOST.replace('(next,','(offset,')),
 (READER,'the question for the number cannot be cancelled',MOST,MOST.replace('next, request.signal','next')),
 (READER,'the read cannot be cancelled','readRows(next, pageRows, maxResponseBytes, request.signal)','readRows(next, pageRows, maxResponseBytes)'),
 (READER,'an answer may be as large as the page only','Math.min(request.maxBytes * 2,','Math.min(request.maxBytes,'),
 (READER,'the next page starts from the beginning','    let bytes = 0;\n    const offset','    let bytes = 0; this.rowsThatFit = Infinity;\n    const offset'),
 (READER,'an answer that is too large ends the transfer',TOO,'throw error;'),
 (READER,'any error is taken for an answer that is too large',TOO,'if (pageRows <= 1) throw error;'),
 (READER,'one row alone is asked for again',TOO,'if (!(error instanceof StoreResponseTooLargeError) || pageRows < 1) throw error;'),
 (READER,'a quarter of the rows instead of half',FIT,FIT.replace('/ 2','/ 4')),
 (READER,'back to 64 rows at once',FIT,'this.rowsThatFit = pageRows > 64 ? 64 : Math.floor(pageRows / 2);'),
 (READER,'never more rows again',GROW,''),
 (READER,'more rows after every answer',GROW,'      this.rowsThatFit *= 2;\n'),
 (READER,'more rows when the answer is half full',GROW,GROW.replace('* 4','* 2')),
 (READER,'the whole page counts, not the answer',GROW,GROW.replace('(bytes - bytesBefore)','bytes')),
 (READER,'as many rows as there are after a small answer',GROW,GROW.replace('this.rowsThatFit *= 2','this.rowsThatFit = Infinity')),
 (SESSION,'a small rest asks for the size, too',REST,''),
 (SESSION,'the size is asked for with every page',KNOWN,'{'),
 (SESSION,'the first graph counts for all of them',KNOWN,'if (this.known === undefined) {'),
 (SESSION,'always all rows',RETURN,'return end - offset;'),
 (SESSION,'always 64 rows',RETURN,'return SYNC_REQUEST_SAFE_PAGE_SIZE;'),
 (SESSION,'over the end of the graph',RETURN,RETURN.replace('? end - offset','? Infinity')),
 (SESSION,'the rest counts from the start of the graph',RETURN,RETURN.replace('? end - offset','? rowCount')),
 (SESSION,'at a graph\'s end the former one counts','if (offset >= end) continue;','if (offset > end) continue;'),
 (SESSION,'the question for the size has no priority',QUESTION,QUESTION.replace("priority: 'background', ",'')),
 (SESSION,'the question for the size cannot be cancelled',QUESTION,QUESTION.replace(', signal','')),
 (SESSION,'the signal gets lost on the way','mostRowsPerRead: (offset, signal) => this.mostRowsPerRead(offset, signal)','mostRowsPerRead: (offset) => this.mostRowsPerRead(offset)'),
]
def run(tests,stop=True):
    bad=[]
    for p,t in tests:
        try:
            r=subprocess.run(['npx','--no-install','vitest','run','--config',CONFIG,f'test/{t}.test.ts'],cwd=f'packages/{p}',capture_output=True,text=True,stdin=subprocess.DEVNULL,timeout=240,env=dict(os.environ,NO_COLOR='1'))
            o=r.stdout+r.stderr; failed=r.returncode!=0
        except subprocess.TimeoutExpired: o='took more than 240 seconds'; failed=True
        names=re.findall(r'× (.{0,110})',o)
        why=[re.sub(r'\s+',' ',x)[:150] for x in re.findall(r'(?:AssertionError|Error): (.{0,160})',o)][:2]
        if failed or names or not re.search(r'Tests .*passed',o): bad.append((t[:34],names[:2] or 'NO RESULT '+o[-300:].replace('\n',' '),why))
        if bad and stop: break
    return bad
for f,n,a,b in M: assert src[f].count(a)==1 and a!=b,(src[f].count(a),n)
M=[m for m in M if re.search(os.environ.get('ONLY','.'),m[1])]
part,parts=int(sys.argv[1]),int(sys.argv[2]); missed=[]
control=run(STORE+SEND,False); print('control',control,flush=True)
if control: sys.exit(1)
for k,(f,n,a,b) in enumerate(M):
    if k%parts!=part: continue
    put(f,src[f].replace(a,b)); r=run(SEND+STORE if f in (READER,SESSION) else STORE+SEND)
    print(('noticed ' if r else 'MISSED  ')+n,r,flush=True)
    if not r: missed.append(n)
    put(f,src[f])
print('RESULT part',part,'missed',missed)
