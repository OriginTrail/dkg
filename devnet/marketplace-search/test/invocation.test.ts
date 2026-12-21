import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { namedMapping, searchMapping } from '../mapping.js';
import { executeSearchQuery, parseInvocation, parseSearchQuery } from '../query.js';

const source = readFileSync(new URL('../search.rq', import.meta.url), 'utf8');

test('a registration maps a second operation without search-specific syntax', () => {
  const mapping = namedMapping(`
    @prefix gc: <urn:dkg:gc:> .
    @prefix xsd: <http://www.w3.org/2001/XMLSchema#> .
    <urn:registration:double> a gc:InvocationMapping ;
       gc:graphId "numbers" ; gc:operation <urn:example:double> ;
       gc:effectClass gc:Pure ; gc:inputMode gc:Named ; gc:template "[{}]" ;
       gc:input [ gc:predicate <urn:arg:n> ; gc:path "/0/n" ; gc:required true ; gc:codec xsd:integer ] ;
       gc:rowsPath "/values" ; gc:maxRows 1 ;
       gc:result [ gc:predicate <urn:arg:double> ; gc:scope gc:Row ; gc:path "/number" ; gc:codec xsd:integer ] .
  `);
  const plan = parseInvocation(
    `PREFIX gc: <urn:dkg:gc:>
    SELECT ?n ?execution WHERE { SERVICE <urn:dkg:invoke> {
      <urn:example:double> gc:invocationId "ddf6bae1-619d-40b7-84a2-08eda9b0f243" ;
        <urn:arg:n> 21 ; <urn:arg:double> ?n ; gc:execution ?execution .
    } }`,
    mapping,
  );
  assert.deepEqual(plan.args, [{ n: 21 }]);
  assert.deepEqual(plan.materialize({ values: [{ number: 42 }] }), [
    { n: '42', execution: plan.executionIri },
  ]);
  assert.throws(() => plan.materialize({ values: [{ number: '42' }] }), /INVALID_PROGRAM_OUTPUT/);
  assert.throws(() => plan.materialize({ values: [{ number: 42 }, { number: 43 }] }), /INVALID_ROW_COUNT/);
});

test('unsafe or unsupported SERVICE forms never reach a paid execution', async () => {
  let calls = 0;
  const app = {
    profile: { iri: searchMapping.profileIri },
    async search() {
      calls++;
      throw new Error('UNEXPECTED_CALL');
    },
  };
  const invalid = [
    source.replace('urn:dkg:invoke', 'urn:dkg:search'),
    source.replace('<urn:dkg:invoke>', '?endpoint'),
    source.replace('marketplace-search:v1', 'unapproved:v1'),
    source.replace('gc:invocationId', 'gc:arguments'),
    source.replace(parseSearchQuery(source).requestId, 'arbitrary'),
    source.replace('search:text', 'search:profile <urn:other> ; search:text'),
    source.replace('search:text', 'search:price 0 ; search:text'),
    source.replace('search:text', 'a <urn:unsupported:constraint> ; search:text'),
    source.replace('Serbian invoice line items', 'č'.repeat(2049)),
    source.replace('search:limit 20', 'search:limit "20"'),
    source.replace('search:limit 20', 'search:limit 21'),
    source.replace('search:limit 20', 'search:limit 1 ; search:limit 2'),
    source.replace('Serbian invoice line items', 'x'.repeat(4097)),
    source.replace('  }\n}', '  } SERVICE <urn:dkg:invoke> {}\n}'),
    source.replace('  }\n}', '  } FILTER (?score > 0)\n}'),
    source.replace('  }\n}', '  } OPTIONAL { ?a ?b ?c }\n}'),
    source.replace('search:languageTag "sr"', 'search:languageTag "sr"@en'),
    source.replace('search:limit 20 ;', ''),
    source.replace('SELECT', 'SELECT ?unbound'),
  ];
  for (const bad of invalid) {
    assert.notEqual(bad, source);
    await assert.rejects(executeSearchQuery(app, bad));
  }
  await assert.rejects(
    executeSearchQuery({ ...app, profile: { iri: 'urn:unapproved' } }, source),
    /PROFILE_NOT_APPROVED/,
  );
  assert.equal(calls, 0);
});

test('aliases, repeated inputs, typed result ordering and outer limit follow the mapping', () => {
  const p = parseSearchQuery(
    source
      .replaceAll('?label', '?name')
      .replace('search:languageTag "sr"', 'search:languageTag "sr", "en", "sr"')
      .replace('LIMIT 20', 'LIMIT 1'),
  );
  assert.deepEqual(p.request.filters.languages, ['en', 'sr']);
  const hit = { offerIri: 'urn:offer:first', seller: '3', serviceId: 'id', score: 2, label: 'lower' };
  const label = 'quoted "text" and\na new line';
  const rows = p.materialize({ hits: [hit, { ...hit, score: 10, label }], partial: false });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, label);
  assert.equal(rows[0].partial, 'false');
  assert.equal(rows[0].execution, p.executionIri);
  assert.deepEqual(p.materialize({ hits: [], partial: false }), []);
});
