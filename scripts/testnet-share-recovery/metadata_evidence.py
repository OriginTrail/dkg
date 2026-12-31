"""Authoritative metadata selection shared by main-run evidence reducers."""
from collections import defaultdict
from rdf_identity import XSD_STRING, quad_multiset, term_identity


def index_authoritative_metadata(rows, metadata_graph):
    index = defaultdict(list)
    for row in rows:
        if (row['g']['type'] == 'uri' and row['g']['value'] == metadata_graph
                and row['s']['type'] == 'uri' and row['p']['type'] == 'uri'):
            index[row['s']['value']].append(row)
    return index


OPERATION_KEYS = frozenset('http://dkg.io/ontology/' + key
                           for key in ('shareOperationId', 'promoteOperationIntent'))


def operation_rows(rows):
    return [row for row in rows if row['p']['value'] in OPERATION_KEYS]


def operation_pair(rows):
    """Return the two literal values only when both properties occur exactly once."""
    from collections import Counter
    prefix = 'http://dkg.io/ontology/'
    original = operation_rows(rows)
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
    return (values[prefix + 'shareOperationId'], values[prefix + 'promoteOperationIntent'])


def preserves_original_operation(before, after, valid_pairs):
    """Preservation is distinct from validity of a newly created final record."""
    original, current = operation_rows(before), operation_rows(after)
    return not original or (operation_pair(original) in valid_pairs
                            and quad_multiset(original) == quad_multiset(current))
