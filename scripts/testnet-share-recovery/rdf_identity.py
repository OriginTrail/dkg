"""Canonical RDF evidence identity shared by metadata and payload reducers.

Comparisons preserve graph scope, row multiplicity and lexical values, while
normalizing language case and implicit xsd:string as rdf-term-identity.mjs does.
All current reducers compare RDF meaning, not backend binding serialization.
"""
from collections import Counter

XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string'
RDF_LANG_STRING = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString'


def term_identity(term):
    if not isinstance(term, dict) or not isinstance(term.get('value'), str):
        raise ValueError('Invalid SPARQL RDF term')
    kind, value = term.get('type'), term['value']
    if kind not in ('uri', 'bnode', 'literal', 'typed-literal'):
        raise ValueError('Unsupported SPARQL RDF term')
    language = term.get('xml:lang') or ''
    datatype = term.get('datatype')
    if not isinstance(language, str) or (datatype is not None and not isinstance(datatype, str)):
        raise ValueError('Invalid SPARQL RDF annotation')
    if kind in ('literal', 'typed-literal') and language and datatype and datatype != RDF_LANG_STRING:
        raise ValueError('Inconsistent language datatype')
    if kind in ('uri', 'bnode'):
        return (kind, value)
    language = language.lower()
    return ('literal', value, RDF_LANG_STRING if language else datatype if datatype is not None else XSD_STRING, language)


def triple_identity(row):
    return tuple(term_identity(row[key]) for key in ('s', 'p', 'o'))


def quad_identity(row):
    return tuple(term_identity(row[key]) for key in ('s', 'p', 'o', 'g'))


def quad_multiset(rows):
    return Counter(quad_identity(row) for row in rows)
