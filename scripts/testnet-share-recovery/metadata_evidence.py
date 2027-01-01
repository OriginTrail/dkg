"""Authoritative metadata selection shared by main-run evidence reducers."""
from collections import Counter, defaultdict
from typing import NamedTuple, Optional
from rdf_identity import XSD_STRING, quad_multiset, term_identity


def index_authoritative_metadata(rows, metadata_graph):
    index = defaultdict(list)
    for row in rows:
        if (row['g']['type'] == 'uri' and row['g']['value'] == metadata_graph
                and row['s']['type'] == 'uri' and row['p']['type'] == 'uri'):
            index[row['s']['value']].append(row)
    return defaultdict(lambda: subject_evidence([]), {s: subject_evidence(rows) for s, rows in index.items()})


OPERATION_KEYS = tuple('http://dkg.io/ontology/' + key
                           for key in ('shareOperationId', 'promoteOperationIntent'))


class SubjectEvidence(NamedTuple):
    rows: list
    operation: list
    pair: Optional[tuple]


def subject_evidence(rows):
    operation = [row for row in rows if row['p']['value'] in OPERATION_KEYS]
    return SubjectEvidence(rows, operation, operation_pair(operation))


def operation_pair(original):
    """Both operation properties must occur exactly once as string literals."""
    if Counter(row['p']['value'] for row in original) != Counter(OPERATION_KEYS):
        return None
    values = {}
    for row in original:
        obj = row['o']
        try:
            string_literal = term_identity(obj) == ('literal', obj['value'], XSD_STRING, '')
        except (ValueError, KeyError):
            return None
        if row['s']['type'] != 'uri' or row['p']['type'] != 'uri' or not string_literal:
            return None
        values[row['p']['value']] = obj['value']
    return tuple(values[key] for key in OPERATION_KEYS)


def preserves_original_operation(before, after, valid_pairs):
    """Preservation is distinct from validity of a newly created final record."""
    return not before.operation or (before.pair in valid_pairs
                                    and quad_multiset(before.operation) == quad_multiset(after.operation))
