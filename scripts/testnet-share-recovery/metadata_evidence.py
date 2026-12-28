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


def valid_operation_record(rows):
    """Require one complete, mutually consistent immutable operation record."""
    import json, re
    from collections import Counter
    prefix = 'http://dkg.io/ontology/'
    predicates = {prefix + 'shareOperationId', prefix + 'promoteOperationIntent'}
    original = [row for row in rows if row['p']['value'] in predicates]
    if Counter(row['p']['value'] for row in original) != Counter({p: 1 for p in predicates}):
        return False
    values = {}
    for row in original:
        obj = row['o']
        try:
            string_literal = term_identity(obj) == ('literal', obj['value'], XSD_STRING, '')
        except (ValueError, KeyError):
            return False
        if row['s']['type'] != 'uri' or row['p']['type'] != 'uri' or not string_literal:
            return False
        values[row['p']['value']] = obj['value']
    try:
        intent = json.loads(values[prefix + 'promoteOperationIntent'])
        if not isinstance(intent, dict):
            return False
        peers = intent.get('allowedPeers')
        peer = intent.get('publisherPeerId')
        if (type(intent.get('version')) is not int or intent['version'] != 1 or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:-]{0,255}', values[prefix + 'shareOperationId'])
                or intent.get('operationId') != values[prefix + 'shareOperationId']
                or type(intent.get('timestampMs')) is not int or not 0 < intent['timestampMs'] <= 9007199254740991
                or type(intent.get('confirmationRequired')) is not bool
                or intent.get('accessPolicy') not in ('public', 'ownerOnly', 'allowList')
                or not isinstance(peers, list) or any(not isinstance(p, str) or not p or p != p.strip() for p in peers)
                or peers != sorted(set(peers)) or (intent['accessPolicy'] == 'allowList') != bool(peers)
                or ('publisherPeerId' in intent and (not isinstance(peer, str) or not peer or peer != peer.strip()))):
            return False
    except (ValueError, TypeError):
        return False
    return True


def preserves_original_operation(before, after):
    """Preservation is distinct from validity of a newly created final record."""
    predicates = {'http://dkg.io/ontology/' + p for p in ('shareOperationId', 'promoteOperationIntent')}
    original = [row for row in before if row['p']['value'] in predicates]
    current = [row for row in after if row['p']['value'] in predicates]
    return not original or (valid_operation_record(original)
                            and quad_multiset(original) == quad_multiset(current))
