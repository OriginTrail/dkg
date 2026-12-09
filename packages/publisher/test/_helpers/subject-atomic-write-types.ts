// Compiled by test:helper-types against src: queue writes must carry explicit attribution.
import type { QueryOptions, Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { controlStoreOptions } from '@origintrail-official/dkg-storage';
import { replaceSubjectAtomicallyOrFallback } from '../../src/subject-atomic-write.js';
declare const store: TripleStore;
declare const quads: Quad[];
declare const unprovenOptions: QueryOptions;
void replaceSubjectAtomicallyOrFallback(store, 'urn:g', 'urn:s', quads, controlStoreOptions('publisher', 'publisher.test'));
// @ts-expect-error a string is no longer an options contract
void replaceSubjectAtomicallyOrFallback(store, 'urn:g', 'urn:s', quads, 'publisher.test');
// @ts-expect-error source must be present, even when other scheduler options are valid
void replaceSubjectAtomicallyOrFallback(store, 'urn:g', 'urn:s', quads, { signal: new AbortController().signal });
// @ts-expect-error QueryOptions alone does not prove the source is present
void replaceSubjectAtomicallyOrFallback(store, 'urn:g', 'urn:s', quads, unprovenOptions);
