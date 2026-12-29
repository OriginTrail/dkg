#!/usr/bin/env python3
"""replay.py ENDPOINT NEW_FOLDER OUT [OLD_FOLDER]: sends every noted text to a Blazegraph as a node does and lists what it refuses although Oxigraph accepts it.
$EXPECTED: names of the machines whose notes have to be there (JSON list). Writes OUT/refused.md and OUT/refused.json.
Exit 1: a refused text is new, a control text did not behave, or notes of the new version are missing.
A refused text is new when no text of the same form is refused with the same message in the older version. One that only a test asks the store for is listed, not counted."""
import collections, glob, json, os, re, sys, time, urllib.error, urllib.request
from concurrent.futures import ThreadPoolExecutor

ENDPOINT, NEW, OUT, OLD = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4] if len(sys.argv) > 4 else ''
BUDGET = float(os.environ.get('SECOND_ROUND_SECONDS', '600'))
SELECT_JSON, GRAPH = 'application/sparql-results+json', 'text/x-nquads, application/n-triples;q=0.9, text/plain;q=0.8'
ACCEPTED = [('query', 'ASK { ?s ?p ?o }'), ('query', 'SELECT ?s WHERE { { ?s ?p ?o } UNION { GRAPH ?g { ?s ?p ?o } } } LIMIT 1')]
# A UNION alone in a GRAPH block that is itself a branch of a UNION.
REFUSED = [('query', 'SELECT ?s WHERE { { GRAPH <urn:control:a> { { ?s <urn:control:p> ?o } UNION { ?s <urn:control:q> ?o } } } UNION { GRAPH <urn:control:b> { ?s <urn:control:r> ?o } } }')]

silence = [0]
def send(kind, text):
    """None when accepted, else (sort, message): refused, late (over the time limit) or silent (no answer)."""
    if silence[0] >= 12: return ('silent', 'not sent: the server stopped answering')
    bare = re.sub(r'<[^<>\s]*>|"(?:[^"\\\n]|\\.)*"|#[^\n]*', ' ', text[:20000])
    form = re.search(r'\b(select|ask|construct|describe)\b', bare, re.I)
    accept = GRAPH if form and form.group(1).lower() in ('construct', 'describe') else SELECT_JSON
    headers = {'Content-Type': f'application/sparql-{kind}; charset=utf-8'}
    if kind == 'query': headers.update({'Accept': accept, 'X-BIGDATA-MAX-QUERY-MILLIS': '20000'})
    for attempt in (1, 2):
        try:
            request = urllib.request.Request(ENDPOINT, data=text.strip().encode('utf-8', 'surrogatepass'), headers=headers)
            with urllib.request.urlopen(request, timeout=45) as answer:
                body = answer.read(4_000_000).decode(errors='replace')
            silence[0] = 0
            # A query that fails after the first bytes ends with the error inside a 200.
            fault = re.search(r'^(?:Caused by: )?(?:java|com|org)\.[\w.$]*(?:Exception|Error)\b.*$', body, re.M) if kind == 'query' else None
            if not fault: return None
            return ('late' if 'QueryTimeout' in body else 'refused', 'inside a 200: ' + message(body))
        except urllib.error.HTTPError as error:
            body = error.read(400_000).decode(errors='replace'); silence[0] = 0
            return ('late' if 'QueryTimeout' in body else 'refused', f'HTTP {error.code} {message(body)}')
        except Exception as error:
            result = ('silent', f'{type(error).__name__} {error}'); time.sleep(3 * attempt)
    silence[0] += 1
    return result

def message(body):
    lines = body.splitlines()
    found = [l for l in lines if l.startswith('Caused by')] or [l for l in lines if re.search(r'(?:Exception|Error)\b', l) and not l.lstrip().startswith('at ')] or lines[-1:] or ['']
    return found[-1].strip()[:300]

same = lambda text: re.sub(r'(?i)(?:urn|did|https?):[^\s"<>\')\]]*', 'IRI', re.sub(r'\b[0-9a-f]{8,}\b|\d+', 'N', re.sub(r'"[^"]*"|\?\w+', '…', text)))[:200]

def load(folder):
    texts, names = {}, {}
    for path in sorted(glob.glob(os.path.join(folder, '**', 'notes.json'), recursive=True)):
        note = json.load(open(path)); names[note['name']] = note
    for path in sorted(glob.glob(os.path.join(folder, '**', 'texts.jsonl'), recursive=True)):
        for line in open(path, encoding='utf-8', errors='replace'):
            try: r = json.loads(line)
            except ValueError: continue
            key = (r['kind'], r['text'])
            kept = texts.get(key)
            # The same text can come from several places, and one from the sources says most.
            if kept is None or (kept.get('refused') and not r.get('refused')) or (bool(kept.get('refused')) == bool(r.get('refused')) and by_test(kept) and not by_test(r)): texts[key] = r
    return texts, names

def by_test(r): return bool(r.get('at')) and all('/test/' in p or '/test-live/' in p for p in r['at'])
def few(texts):
    """Up to three texts of one form: the shortest, the longest and one between them."""
    forms = collections.defaultdict(list)
    for r in texts.values():
        if not r.get('refused'): forms[(r['shape'], by_test(r))].append(r)
    chosen = {}
    for rs in forms.values():
        rs.sort(key=lambda r: (len(r['text']), r['text']))
        for r in (rs[0], rs[len(rs) // 2], rs[-1]): chosen[(r['kind'], r['text'])] = r
    return chosen, len({s for s, _ in forms})

os.makedirs(OUT, exist_ok=True); began = time.time(); problems, lines = [], []
say = lambda t='': lines.append(t)
def controls(when):
    for kind, text in ACCEPTED:
        got = send(kind, text)
        if got: problems.append(f'control {when}: a text that has to be accepted was not ({got[1][:160]})')
    for kind, text in REFUSED:
        got = send(kind, text)
        if not got or got[0] != 'refused': problems.append(f'control {when}: a text that has to be refused was not ({got[1][:160] if got else "accepted"})')
controls('before')
new_all, new_names = load(NEW); old_all, old_names = load(OLD) if OLD else ({}, {})
(new, new_forms), (old, old_forms) = few(new_all), few(old_all)
expected = json.loads(os.environ.get('EXPECTED') or '[]')
for name in expected:
    note = {**new_names, **old_names}.get(name)
    if note and note.get('ok'): continue
    text = f'{name}: {"some of its tests noted nothing" if note else "no notes"}'
    problems.append(text) if name.startswith('new-') else say(f'- {text}: a refused text can look new because of that')
if not new: problems.append('no texts of the new version')

results, rounds = {}, {}
def run(name, keys, workers, until=None):
    def one(key):
        if until and time.time() > until: return key, 'skipped'
        return key, send(*key)
    started = time.time(); skipped = 0
    with ThreadPoolExecutor(workers) as pool:
        for key, got in pool.map(one, keys):
            if got == 'skipped': skipped += 1
            elif got and (key not in results or results[key][0] != 'refused'): results[key] = got
    rounds[name] = f'{name}: {len(keys) - skipped} in {time.time() - started:.0f} s' + (f', {skipped} left out for time' if skipped else '')
both = {**old, **new}
queries = sorted((k for k in both if k[0] == 'query'), key=lambda k: (k not in new, len(k[1]), k[1]))
# Data last, so that the second round of queries finds something. One after the other: this server does not take updates side by side well.
updates = sorted((k for k in both if k[0] == 'update'), key=lambda k: ('INSERT DATA' in k[1][:3000].upper(), len(k[1]), k[1]))
run('queries on an empty store', queries, 4); run('updates', updates, 1); run('queries again, with data', queries, 4, time.time() + BUDGET)
controls('after')

old_refused = {(w, same(results[k][1])) for k, r in old.items() if k in results and results[k][0] == 'refused' for w in (r['shape'], r['wide'])}
groups = {'new': [], 'test': [], 'known': [], 'old': [], 'late': [], 'silent': []}
for key, (sort, text) in results.items():
    r = new.get(key) or old[key]
    if sort != 'refused': groups[sort].append((r, text)); continue
    if key not in new: groups['old'].append((r, text)); continue
    known = (r['shape'], same(text)) in old_refused or (r['wide'], same(text)) in old_refused
    groups['known' if known else 'test' if by_test(r) else 'new'].append((r, text))
    if key in old: groups['old'].append((r, text))
def table(title, rows, note=''):
    say(f'\n## {title}: {len({r["shape"] for r, _ in rows})} forms\n')
    if note: say(note + '\n')
    by = collections.defaultdict(list)
    for r, text in rows: by[same(text)].append((r, text))
    for _, rs in sorted(by.items(), key=lambda x: -len(x[1])):
        forms = {r['shape']: (r, text) for r, text in sorted(rs, key=lambda x: -len(x[0]['text']))}
        say(f'**{len(forms)}x** `{list(forms.values())[0][1].replace("`", chr(39))}`\n')
        for r, _ in list(forms.values())[:12]:
            say(f'- {r["kind"]}, asked at {", ".join(r.get("at") or ["an unknown place"])}{" (test " + r["test"] + ")" if r.get("test") else ""}')
            say('  ```sparql\n  ' + re.sub(r'\s+', ' ', r['text']).replace('```', "'''")[:900] + '\n  ```')
        if len(forms) > 12: say(f'- and {len(forms) - 12} more, in refused.json')
if groups['new']: problems.append(f'{len({r["shape"] for r, _ in groups["new"]})} new forms are refused')
# One that gets no answer in the older version either is no reason to stop: it is listed, but not counted.
silent_before = {r['shape'] for k, r in old.items() if results.get(k, ('',))[0] == 'silent'}
silent = [r for r, _ in groups['silent'] if (r['kind'], r['text']) in new and r['shape'] not in silent_before]
if silent: problems.append(f'{len(silent)} texts of the new version got no answer')
head = ['# SPARQL texts that Blazegraph refuses and Oxigraph accepts', '', '**Not passed:** ' + '; '.join(problems) if problems else '**Passed.**', '',
    f'New version: {len(new)} texts in {new_forms} forms from {len(new_names)} machines. Older version: {len(old)} texts in {old_forms} forms from {len(old_names)} machines.',
    f'Refused by Oxigraph, too, and not sent: {sum(bool(r.get("refused")) for r in new_all.values())} texts of the new version.', f'Sent: {"; ".join(rounds.values())}. Whole time {time.time() - began:.0f} s.', '']
table('New and refused', groups['new']); table('New and refused, asked only by a test', groups['test'], 'A test asks the store itself. Not counted.')
table('Refused, in the older version as well', groups['known'], 'Not counted.')
if OLD: table('All refused texts of the older version', groups['old'], 'Not counted: possible older faults.')
table('Over the time limit of 20 s', groups['late'], 'Not refused.'); table('No answer', groups['silent'])
failed = [(name, lane, l) for name, note in sorted({**new_names, **old_names}.items()) for lane, l in note['lanes'].items()]
say('\n## What the tests noted\n\n| machine | tests of | exit | files | processes with the recorder | tests | failed | texts | forms |\n|---|---|---|---|---|---|---|---|---|')
for name, lane, l in failed: say(f'| {name} | {lane} | {l["exit"]} | {l["files"]} | {l["workers"]}{" (fewer than files)" if l["workers"] < l["files"] else ""} | {l["tests"]} | {len(l["failed"])} | {l["texts"]} | {l["forms"]} |')
if any(l['failed'] for _, _, l in failed):
    say('\nFailed tests (they still noted their texts):\n')
    for name, lane, l in failed:
        for test in l['failed'][:15]: say(f'- {name}: {test}')
report = '\n'.join(head + lines) + '\n'
open(os.path.join(OUT, 'refused.md'), 'w').write(report)
json.dump({'passed': not problems, 'problems': problems, **{k: [{**r, 'message': m} for r, m in v] for k, v in groups.items()}}, open(os.path.join(OUT, 'refused.json'), 'w'), indent=1)
print(report[:60_000])
if os.environ.get('GITHUB_STEP_SUMMARY'): open(os.environ['GITHUB_STEP_SUMMARY'], 'a').write(report[:900_000])
sys.exit(1 if problems else 0)
