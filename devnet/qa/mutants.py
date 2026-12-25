#!/usr/bin/env python3
"""mutants.py check AREA: tries every patch of mutants/AREA.patches with git apply --check in the qa-next worktree (on the Mac),
and with a third word "tests" also says how many test files each break will be tried with.
mutants.py run FILE PART PARTS: on a hosted runner, from the root of the checkout: applies every PARTS-th patch and runs the tests of its package:
1. those of the unit configuration that import the changed file, 2. all of that configuration that depend on it, 3. with the full configuration (which
starts a chain where the package needs one) those that import the file or name what it exports or the changed function. Then it takes the patch back and
prints CAUGHT, UNNOTICED or UNCLEAR for each."""
import os, re, subprocess, sys, tempfile, time

QA_NEXT = '/Users/aleatoric/dkg-src/.claude/worktrees/qa-next'
WORDS = {'if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'constructor', 'await', 'super', 'new', 'typeof'}

def sections(file):
    text = open(file, encoding='utf-8').read()
    out = []
    for part in re.split(r'(?m)^### ', text)[1:]:
        head, _, body = part.partition('\n')
        at = body.find('--- a/')
        out.append((head.strip(), body[:at].strip().lstrip('# ').strip(), body[at:].rstrip('\n') + '\n'))
    return out

def git(args, patch, cwd):
    with tempfile.NamedTemporaryFile('w', suffix='.patch', delete=False, encoding='utf-8') as f: f.write(patch)
    return subprocess.run(['git', 'apply', *args, f.name], cwd=cwd, capture_output=True, text=True)

def chosen(root, package, patch):
    """The changed files, the tests that import them, and the tests that name something of them (at most 40, the most telling first)."""
    folder = f'{root}/packages/{package}'
    changed = [p[len(f'packages/{package}/'):] for p in re.findall(r'(?m)^\+\+\+ b/(\S+)', patch)]
    names = set()
    for file in changed:
        source = open(f'{folder}/{file}', encoding='utf-8').read()
        names |= set(re.findall(r'(?m)^export (?:default )?(?:abstract )?(?:async )?(?:class|function|const) (\w{6,})', source))
        lines = source.split('\n')
        for start in re.findall(r'(?m)^@@ -(\d+)', patch):
            for line in reversed(lines[:int(start) + 3]):
                m = re.match(r'\s{0,4}(?:export )?(?:(?:private|protected|public|static|override|async) )*(?:function )?\*?(\w{5,})\s*(?:<[^>]*>)?\(', line)
                if m and m.group(1) not in WORDS and line.rstrip().endswith(('{', '(', ',')): names.add(m.group(1)); break
    stems = [re.sub(r'\.tsx?$', '', os.path.basename(c)) for c in changed]
    near, telling = [], []
    for t in subprocess.run(['git', 'ls-files', 'test'], cwd=folder, capture_output=True, text=True).stdout.split():
        if not re.search(r'\.test\.tsx?$', t): continue
        text = open(f'{folder}/{t}', encoding='utf-8').read()
        if any(f'/{s}.js' in text for s in stems): near.append(t)
        elif names:
            n = len(re.findall(r'\b(?:' + '|'.join(map(re.escape, names)) + r')\b', text))
            if n: telling.append((-n, t))
    return changed, near, near + [t for _, t in sorted(telling)][:max(0, 40 - len(near))]

if sys.argv[1] == 'check':
    file = f'/Users/aleatoric/dkg-release-evidence/qa-20261225/mutants/{sys.argv[2]}.patches'
    bad = 0; names = set()
    for name, what, patch in sections(file):
        r = git(['--check'], patch, QA_NEXT)
        problem = r.stderr.strip() if r.returncode else 'name used twice' if name in names else '' if what else 'no line that says what is broken'
        if not re.fullmatch(r'[a-z0-9-]+/[a-z0-9-]+', name): problem = problem or 'name must be <package>/<short-name>'
        elif not os.path.isdir(f"{QA_NEXT}/packages/{name.split('/')[0]}"): problem = problem or 'no such package folder'
        names.add(name)
        if problem: bad += 1; print(f'{name}: {problem[:300]}')
        elif len(sys.argv) > 3:
            changed, near, named = chosen(QA_NEXT, name.split('/')[0], patch); print(f'{name}: {len(near)} import it, {len(named)} name it')
    print(f'{len(names)} breaks, {bad} with a problem'); sys.exit(1 if bad else 0)

file, part, parts = sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
root = os.getcwd(); survivors = 0
for name, what, patch in sections(file)[part - 1::parts]:
    package = name.split('/')[0]; folder = f'{root}/packages/{package}'
    if git([], patch, root).returncode: print(f'UNCLEAR   {name}: the patch does not apply'); continue
    changed, near, named = chosen(root, package, patch)
    unit = os.path.exists(f'{folder}/vitest.unit.config.ts')
    config = 'vitest.unit.config.ts' if unit else 'vitest.config.ts'
    rounds = ([(config, ['run', *near])] if near else []) + [(config, ['related', *changed, '--run'])]
    if unit and named: rounds.append(('vitest.config.ts', ['run', *named]))
    start = time.time(); notes = []; verdict = 'UNNOTICED'
    for config, args in rounds:
        try:
            r = subprocess.run(['pnpm', 'exec', 'vitest', *args, '--config', config, '--bail', '1', '--reporter', 'dot', '--passWithNoTests'],
                               cwd=folder, capture_output=True, text=True, timeout=2400, env={**os.environ, 'NO_COLOR': '1', 'CI': 'true'})
            text = r.stdout + r.stderr; code = r.returncode
        except subprocess.TimeoutExpired as e:
            text = e.stdout.decode(errors='replace') if isinstance(e.stdout, bytes) else (e.stdout or ''); code = 0; notes.append('cut off after 40 minutes')
        tests = re.search(r'\n\s+Tests +(.*)', text); failed = re.findall(r'(?m)^ FAIL +(.*)', text)
        notes.append((tests.group(1) if tests else 'no test').strip())
        if code != 0:
            verdict = 'CAUGHT' if failed else 'UNCLEAR'
            notes.append(failed[0][:200] if failed else text.strip()[-600:].replace('\n', ' / ')); break
    if verdict == 'UNNOTICED': survivors += 1
    print(f"{verdict:9} {name} ({time.time() - start:.0f} s, {len(near)} import it, {len(named)} name it): {' | '.join(notes)}", flush=True)
    if verdict == 'UNNOTICED': print(f'          {what}', flush=True)
    r = git(['-R'], patch, root)
    if r.returncode: sys.exit(f'could not take back {name}: {r.stderr}')
print(f'{survivors} unnoticed')
