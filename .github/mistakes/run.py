# Deliberate mistakes in "answer for a graph with many shares in seconds" and "send every value once when a page ends between them", one at a time.
# run.py PART PARTS, from the root of the repository.
import subprocess,os,re,sys
R='packages/agent/src/sync/responder/'
ORDER,FILTER,READER='packages/storage/src/row-order.ts',R+'exact-graph-cursor-filter.ts',R+'exact-graph-reader.ts'
SWM,PLAN,HANDLER,PAYLOAD,BATCH=R+'fresh-swm-data.ts',R+'graph-plan.ts',R+'sync-handler.ts',R+'exact-graph-payload.ts',R+'exact-graph-snapshot-batch.ts'
FILES=[ORDER,FILTER,READER,SWM,PLAN,HANDLER,PAYLOAD,BATCH]
src={f:open(f,encoding='utf8').read() for f in FILES}
def put(f,text): open(f,'w',encoding='utf8').write(text)
CONFIG=os.path.abspath('.github/mistakes/src.config.mjs')
PAGES=[('agent',t) for t in ['sync-responder-page-ends','sync-exact-plan-session','sync-responder-oversized-fallback','sync-responder-concurrent-interleaving','sync-exact-data-session-contract']]+[('storage','bounded-rdf')]
SHARES=[('agent',t) for t in ['sync-responder-many-shares','sync-responder-swm-subgraphs','sync-responder-perf','sync-responder-rootless-perf','sync-responder-oversized-fallback','sync-responder-concurrent-interleaving','sync-responder-swm-meta-ceiling','sync-byte-budget-pages','exact-graph-snapshot-batch','sync-responder-large-graph-stack-overflow']]
KEYS="'?s ?p STR(?o) DATATYPE(?o) LANG(?o) ?o'"
SEEKS="return sparqlEngineOf(store) !== 'blazegraph' && !s.startsWith('_:');"
FROM='`(isIRI(?s) && STR(?s) > STR(${subject})) || (?s = ${subject} && STR(?p) >= STR(${formatTerm(p)}))`'
SAME='if (row.s !== s || row.p !== p || row.g !== graph) break;'
BEFORE='''    if (before?.graph !== graph) return;
    if (before.s === s && before.p === p) seen += before.seen;
'''
NOTE='  if (rows.length > 0) plan.bytesPerRow = bytes / rows.length;\n'
FITS='if (noteSize(plan, rows) <= maxBytes) return { width, rows };'
CHANGED='        plan.graphsReadAlone.add(error.difference.graph);\n        continue;\n'
TOO='        continue;\n      }\n      if (!(error instanceof StoreResponseTooLargeError)) throw error;'
ROOM='Math.min(room.maxBytesEstimate, TOGETHER_MAX_BYTES)'
HALF='mostRows = Math.floor(together.reduce((sum, { rowCount }) => sum + rowCount, 0) / 2);'
PATTERN='${roots === null ? `GRAPH <${assertSafeIri(graph)}> { ?s ?p ?o }` : freshSwmRowsPattern(graph, roots)}'
WHOLE='''      if (whole) return keep(whole);
      step = Math.max(build.pageRows, Math.floor(entry.rowCount / 2) + 1);
'''
OVER='        if (maxResponseBytes === roomLeft) throw build.overflow('
STEP='        step = Math.max(build.pageRows, Math.floor(step / 2));'
SMALL='const whole = entry.roots === null && entry.rowCount <= SMALL_SHARE_MAX_ROWS'
TOGETHER='''skip > 0
      ? { width: 1, rows: undefined }
      : await readTogether('''
M=[
 # Page ends.
 (ORDER,'sorted by value, as before',KEYS,"'?s ?p ?o'"),
 (ORDER,'sorted by the letters of the text only',KEYS,"'?s ?p STR(?o)'"),
 (ORDER,'the property does not count',KEYS,"'?s STR(?o) DATATYPE(?o) LANG(?o) ?o'"),
 (FILTER,'every page skips by number',SEEKS,"return false && sparqlEngineOf(store) !== 'blazegraph' && !s.startsWith('_:');"),
 (FILTER,'a place with a blank node is compared, too',SEEKS,"return sparqlEngineOf(store) !== 'blazegraph';"),
 (FILTER,'the rest of the property is left out',FROM,FROM.replace('STR(?p) >= STR(','STR(?p) > STR(')),
 (FILTER,'the later properties are left out',FROM,FROM.replace('STR(?p) >= STR(','STR(?p) = STR(')),
 (FILTER,'blank nodes come again',FROM,FROM.replace('isIRI(?s) && ','(isBLANK(?s) || true) && ')),
 (FILTER,'the entity itself comes again',FROM,FROM.replace('STR(?s) > STR(','STR(?s) >= STR(')),
 (READER,'values that were sent come again','OFFSET ${seek ? seek.seen : entryOffset}','OFFSET ${seek ? 0 : entryOffset}'),
 (READER,'one value is left out','OFFSET ${seek ? seek.seen : entryOffset}','OFFSET ${seek ? seek.seen + 1 : entryOffset}'),
 (READER,'other entities count, too',SAME,SAME.replace('row.s !== s || ','')),
 (READER,'other properties count, too',SAME,SAME.replace('row.p !== p || ','')),
 (READER,'the graph before counts, too',SAME,SAME.replace(' || row.g !== graph','')),
 (READER,'a page of one property counts itself only',BEFORE,''),
 (READER,'a page of one property always adds the place before',BEFORE,BEFORE.replace('if (before.s === s && before.p === p) ','')),
 (READER,'an unknown place counts as a beginning',BEFORE,'    if (before?.graph === graph && before.s === s && before.p === p) seen += before.seen;\n'),
 (READER,'the place before is asked for at a graph\'s beginning, too','if (seen === rows.length && seen < graphOffset) {','if (seen === rows.length) {'),
 (READER,'the order of the last value only','ORDER BY ${ROW_ORDER}\n        OFFSET ${seek','ORDER BY ?s ?p\n        OFFSET ${seek'),
 # Many shares: how much is read at once.
 (SWM,'the size of the last answer is forgotten',NOTE,''),
 (SWM,'an answer beyond its room counts',FITS,'noteSize(plan, rows); return { width, rows };'),
 (SWM,'the room of the caller does not count',ROOM,'TOGETHER_MAX_BYTES'),
 (SWM,'no limit but the room of the caller',ROOM,'room.maxBytesEstimate'),
 (SWM,'a share that changed ends the answer',CHANGED,'        throw error;\n'),
 (SWM,'a share that changed is asked for again',CHANGED,'        continue;\n'),
 (SWM,'after a change all shares are read alone',CHANGED,CHANGED.replace('error.difference.graph);','error.difference.graph); for (const entry of plan.entries) plan.graphsReadAlone.add(entry.graph);')),
 (SWM,'an answer that is too large ends it',TOO,TOO.replace('if (!(error instanceof StoreResponseTooLargeError)) throw error;','throw error;')),
 (SWM,'any error is taken for an answer that is too large',TOO,'        continue;\n      }'),
 (SWM,'after an answer that is too large every share alone',HALF,'mostRows = 1;'),
 (SWM,'graphs with older shares are read together, too','first, mostRows, plan.graphsReadAlone)','first, mostRows, new Set())'),
 (SWM,'the read of several goes on when the peer has gone','snapshotResponseByteLimit(maxBytes), signal)','snapshotResponseByteLimit(maxBytes))'),
 # One share alone.
 (SWM,'rows of older shares come twice','SELECT DISTINCT ?s ?p ?o','SELECT ?s ?p ?o'),
 (SWM,'everything in a graph with older shares is sent',PATTERN,'GRAPH <${assertSafeIri(graph)}> { ?s ?p ?o }'),
 (SWM,'a share has no order','    ORDER BY ${ROW_ORDER}\n',''),
 (SWM,'the read of one share has no priority',"priority: 'background', source: 'sync.responder.readFreshSwmDataRowsPage'","source: 'sync.responder.readFreshSwmDataRowsPage'"),
 (SWM,'the read of one share has no limit and no end',"{ ...options, priority: 'background', source: 'sync.responder.readFreshSwmDataRowsPage' }","{ priority: 'background', source: 'sync.responder.readFreshSwmDataRowsPage' }"),
 # Kept for a session.
 (SWM,'too many rows are read before anybody notices','  build.checkPlan(plan.totalRows);\n',''),
 (SWM,'more rows are kept than allowed',"    if (rows.length > build.maxRows) throw build.overflow('rows', rows.length, bytesEstimate);\n",''),
 (SWM,'more bytes are kept than allowed',"    if (bytesEstimate > build.maxBytesEstimate) throw build.overflow('bytes', rows.length, bytesEstimate);\n",''),
 (SWM,'the bytes of a share are not added up','    bytesEstimate += noteSize(plan, read);\n','    noteSize(plan, read);\n'),
 (SWM,'a share that does not fit is left out',WHOLE,'      return keep(whole ?? []);\n'),
 (SWM,'only the first part of a large share',  '        if (some.length < step) return;\n','        return;\n'),
 (SWM,'the same part again','        skip += step;\n',''),
 (SWM,'a part that is too large is never too much',OVER,OVER.replace('maxResponseBytes === roomLeft','false')),
 (SWM,'a part that is too large is too much at once',OVER,OVER.replace('maxResponseBytes === roomLeft','true')),
 (SWM,'the parts get smaller than a page',STEP,'        step = Math.floor(step / 2);'),
 (SWM,'nobody else gets a turn','    if (i < plan.entries.length) await yieldToEventLoop();\n',''),
 (SWM,'only the first of the shares read together counts','    i += together.width;\n','    i += 1;\n'),
 # Page by page.
 (SWM,'rows beyond the count push out the next share','Math.min(remaining, entry.rowCount - skip)','remaining'),
 (SWM,'a small share is sorted by the store',SMALL,'const whole = false'),
 (SWM,'a large share is read whole for each page',SMALL,'const whole = entry.roots === null'),
 (SWM,'a graph with older shares is read whole',SMALL,'const whole = entry.rowCount <= SMALL_SHARE_MAX_ROWS'),
 (SWM,'a share begins anew on the next page','whole.slice(skip, skip + wanted)','whole.slice(0, wanted)'),
 (SWM,'the read of a small share goes on when the peer has gone','maxBytesEstimate: ALONE_MAX_BYTES }, signal)','maxBytesEstimate: ALONE_MAX_BYTES })'),
 (SWM,'the read of a large share goes on when the peer has gone','readSortedRows(store, entry, skip, wanted, { signal })','readSortedRows(store, entry, skip, wanted, {})'),
 (SWM,'a full page reads on','remaining > 0 && letters < maxPageBytes;','remaining > 0;'),
 (SWM,'the text of a value does not count','letters += row.s.length + row.o.length + row.g.length;','letters += row.s.length + row.g.length;'),
 (SWM,'the shares before the page are not skipped','      skip -= entry.rowCount;\n','      skip = 0;\n'),
 (SWM,'the rest of a share is read together with others',TOGETHER,'await readTogether(' if False else 'false\n      ? { width: 1, rows: undefined }\n      : await readTogether('),
 (SWM,'more shares than the page has room for','{ maxRows: remaining, maxBytesEstimate: TOGETHER_MAX_BYTES }','{ maxRows: Infinity, maxBytesEstimate: TOGETHER_MAX_BYTES }'),
 # The plan, and what it hands on.
 (PLAN,'graphs with older shares are not marked','graphsReadAlone: new Set(byRoots.map(({ graph }) => graph)),','graphsReadAlone: new Set(),'),
 (PLAN,'one question for each share','chunkValues([...exactGraphs], FRESH_SWM_PLAN_QUERY_GRAPH_CHUNK)','chunkValues([...exactGraphs], 1)'),
 (PLAN,'a graph with both kinds of shares is counted twice','.filter(([graph]) => !exactGraphs.has(graph))','.filter(([graph]) => graph.length > 0 || !exactGraphs.has(graph))'),
 (PLAN,'the bytes of a page get lost on the way','{ signal, maxPageBytes: params.maxPageBytes }','{ signal }'),
 (PLAN,'the signal gets lost on the way','{ signal, maxPageBytes: params.maxPageBytes }','{ maxPageBytes: params.maxPageBytes }'),
 (HANDLER,'a page may always end early','maxPageBytes: usesByteBudgetPage ? pageFraming.maxPageBytes : undefined','maxPageBytes: pageFraming.maxPageBytes'),
 (HANDLER,'a page never ends early','maxPageBytes: usesByteBudgetPage ? pageFraming.maxPageBytes : undefined','maxPageBytes: undefined'),
 (PAYLOAD,'one row too many goes unnoticed',"payload.kind === 'loaded' && payload.rows.length <= limits.maxRows ? payload.rows","payload.kind === 'loaded' ? payload.rows"),
 (PAYLOAD,'the row that tells of others is not asked for','LIMIT ${maxRows + 1}','LIMIT ${maxRows}'),
 (PAYLOAD,'a whole share keeps the order of the store','rows: rows.sort(compareRows) }','rows }'),
 (PAYLOAD,'the signal does not reach the store',"signal, priority: 'background', source: 'sync.responder.readExactGraphSnapshot',","priority: 'background', source: 'sync.responder.readExactGraphSnapshot',"),
 (BATCH,'the signal does not reach the store, several shares',"signal, priority: 'background', source: 'sync.responder.readExactGraphSnapshotBatch'","priority: 'background', source: 'sync.responder.readExactGraphSnapshotBatch'"),
 (BATCH,'the wrong share is blamed',"{ graph: g!, expected: expected.get(g!)!, found: graphRows.length + 1 }","{ graph: entries[0]!.graph, expected: expected.get(g!)!, found: graphRows.length + 1 }"),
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
if sys.argv[1]=='check': print(len(M),'mistakes, every text found once'); sys.exit(0)
part,parts=int(sys.argv[1]),int(sys.argv[2]); missed=[]
ALL=list(dict.fromkeys(SHARES+PAGES))
control=run(ALL,False); print('control',control,flush=True)
if control: sys.exit(1)
for k,(f,n,a,b) in enumerate(M):
    if k%parts!=part: continue
    put(f,src[f].replace(a,b)); r=run(PAGES+SHARES if f in (ORDER,FILTER,READER) else SHARES+PAGES)
    print(('noticed ' if r else 'MISSED  ')+n,r,flush=True)
    if not r: missed.append(n)
    put(f,src[f])
print('RESULT part',part,'missed',missed)
