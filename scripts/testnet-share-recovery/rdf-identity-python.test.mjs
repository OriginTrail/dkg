import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { bindingTermIdentity } from './rdf-term-identity.mjs';

function python(code, input) {
  const result = spawnSync('python3', ['-c', code], { cwd: fileURLToPath(new URL('.', import.meta.url)),
    input: JSON.stringify(input), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('Python evidence identity matches JavaScript for all RDF term kinds and encodings', () => {
  const terms = [
    { type: 'uri', value: 'urn:identity' }, { type: 'bnode', value: 'urn:identity' },
    { type: 'literal', value: 'urn:identity' }, { type: 'literal', value: 'line\né' },
    { type: 'typed-literal', value: 'line\né', datatype: 'http://www.w3.org/2001/XMLSchema#string' },
    { type: 'literal', value: '01', datatype: 'urn:number' }, { type: 'literal', value: '1', datatype: 'urn:number' },
    { type: 'literal', value: 'value', 'xml:lang': 'FR' },
    { type: 'typed-literal', value: 'value', 'xml:lang': 'fr', datatype: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString' },
  ];
  assert.deepEqual(python('import json,sys; from rdf_identity import term_identity; print(json.dumps([term_identity(t) for t in json.load(sys.stdin)]))', terms), terms.map(bindingTermIdentity));
  const invalid = [{ type: 'literal', value: 'v', 'xml:lang': 'fr', datatype: 'urn:other' }, { type: 'unknown', value: 'v' }];
  for (const term of invalid) assert.throws(() => bindingTermIdentity(term));
  assert.deepEqual(python(`import json,sys
from rdf_identity import term_identity
answers=[]
for term in json.load(sys.stdin):
 try: term_identity(term); answers.append(False)
 except ValueError: answers.append(True)
print(json.dumps(answers))`, invalid), [true, true]);
});

test('quad equality preserves scope, kinds and multiplicity; storage encoding is an explicit stricter policy', () => {
  const row = { s: { type: 'uri', value: 'urn:s' }, p: { type: 'uri', value: 'urn:p' },
    o: { type: 'literal', value: 'value' }, g: { type: 'uri', value: 'urn:g' } };
  const equivalent = { ...row, o: { ...row.o, type: 'typed-literal', datatype: 'http://www.w3.org/2001/XMLSchema#string' } };
  const variants = [equivalent,
    { ...row, o: { ...row.o, datatype: 'urn:other' } }, { ...row, o: { ...row.o, 'xml:lang': 'fr' } },
    { ...row, o: { type: 'uri', value: 'value' } }, { ...row, g: { ...row.g, value: 'urn:other' } },
    { ...row, s: { ...row.s, type: 'bnode' } }];
  const result = python(`import json,sys
from rdf_identity import quad_multiset
row,variants=json.load(sys.stdin)
print(json.dumps({'semantic':[quad_multiset([row]) == quad_multiset([v]) for v in variants],
'encoding':quad_multiset([row], 'storage-encoding') == quad_multiset([variants[0]], 'storage-encoding'),
'duplicates':quad_multiset([row]) == quad_multiset([row,row])}))`, [row, variants]);
  assert.deepEqual(result, { semantic: [true, false, false, false, false, false], encoding: false, duplicates: false });
});
