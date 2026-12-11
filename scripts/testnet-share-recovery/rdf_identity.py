"""RDF evidence identity. Semantic equality is the default; encoding equality is explicit.

Both policies preserve row multiplicity and graph scope. RDF equality keeps lexical
values (no numeric coercion), folds language case and implicit xsd:string, and
matches rdf-term-identity.mjs. storage-encoding additionally keeps the original
SPARQL binding kind and the presence/spelling of datatype and language fields.
"""
from collections import Counter

XSD_STRING = 'http://www.w3.org/2001/XMLSchema#string'
RDF_LANG_STRING = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString'


def term_identity(term, policy='rdf'):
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
    if policy == 'storage-encoding':
        return (kind, value, 'datatype' in term, datatype, 'xml:lang' in term, term.get('xml:lang'))
    if policy != 'rdf':
        raise ValueError('Unknown RDF equality policy')
    if kind in ('uri', 'bnode'):
        return (kind, value)
    language = language.lower()
    return ('literal', value, RDF_LANG_STRING if language else datatype if datatype is not None else XSD_STRING, language)


def triple_identity(row, policy='rdf'):
    return tuple(term_identity(row[key], policy) for key in ('s', 'p', 'o'))


def quad_identity(row, policy='rdf'):
    return tuple(term_identity(row[key], policy) for key in ('s', 'p', 'o', 'g'))


def quad_multiset(rows, policy='rdf'):
    return Counter(quad_identity(row, policy) for row in rows)
