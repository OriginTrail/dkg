"""Pure reducers over the captured durable share evidence."""

from collections import Counter, defaultdict
from datetime import datetime
from math import ceil

from metadata_evidence import preserves_original_operation
from rdf_identity import XSD_STRING, quad_multiset, term_identity


DKG = 'http://dkg.io/ontology/'
SEAL_PUBLICATION_PREDICATES = {DKG + key for key in ('memoryLayer', 'publishedAtTx', 'publishedAtBlock')}


def property_values(rows, predicate):
    return [row['o']['value'] for row in rows if row['p']['value'] == DKG + predicate]


def exact_property(rows, predicate, expected, kind='literal'):
    values = [row['o'] for row in rows if row['p']['type'] == 'uri' and row['p']['value'] == DKG + predicate]
    if len(values) != 1:
        return False
    try:
        expected_term = ('uri', expected) if kind == 'uri' else ('literal', expected, XSD_STRING, '')
        return term_identity(values[0]) == expected_term
    except ValueError:
        return False


def reduce_asset(name, *, published, seal, before_seal, current, before_lifecycle,
                 graph_proof, inventory, catalog_occurrences, valid_pairs):
    lifecycle = current.rows
    operation_ids = property_values(current.operation, 'shareOperationId')
    final_operation_valid = current.pair in valid_pairs
    inventory_operation_valid = (
        len(inventory) == 1 and final_operation_valid and len(operation_ids) == 1
        and inventory[0]['share_operation_id'] == operation_ids[0]
    )
    expected_state, expected_layer = ('published', 'VM') if published else ('promoted', 'SWM')
    roots = property_values(before_seal, 'assertionMerkleRoot')
    lifecycle_complete = (
        exact_property(lifecycle, 'state', expected_state)
        and exact_property(lifecycle, 'memoryLayer', expected_layer)
        and exact_property(lifecycle, 'assertionGraph', graph_proof['requiredGraph'], 'uri')
        and len(roots) == 1
        and exact_property(lifecycle, 'vmCurrentAssertion' if published else 'swmCurrentAssertion', roots[0])
        and (published or exact_property(lifecycle, 'swmShareComplete', 'true'))
    )

    def sealed_rows(rows):
        return quad_multiset(row for row in rows if row['p']['value'] not in SEAL_PUBLICATION_PREDICATES)

    return {
        'name': name,
        'lifecycleComplete': lifecycle_complete,
        'kaUal': property_values(seal, 'kaUal'),
        'version': property_values(seal, 'assertionVersion'),
        'sealUnchanged': sealed_rows(seal) == sealed_rows(before_seal),
        'state': property_values(lifecycle, 'state'),
        'memoryLayer': property_values(lifecycle, 'memoryLayer'),
        'operationId': operation_ids,
        'originalOperationPreserved': preserves_original_operation(before_lifecycle, current, valid_pairs),
        'finalOperationValid': final_operation_valid,
        'intent': property_values(current.operation, 'promoteOperationIntent'),
        'completion': property_values(lifecycle, 'swmShareComplete'),
        **graph_proof,
        'inventoryOperationValid': inventory_operation_valid,
        'inventoryOccurrences': len(inventory),
        'catalogOccurrences': catalog_occurrences,
    }


def reduce_assets(names, *, context_graph, author, published, index, before, graph_proofs, inventory, catalog, valid_pairs):
    inventory_by_name = defaultdict(list)
    for row in inventory:
        inventory_by_name[row['assertion_coordinate']].append(row)
    catalog_counts = Counter(row['assertionCoordinate'] for row in catalog)
    return [
        reduce_asset(
            name,
            published=name in published, valid_pairs=valid_pairs,
            seal=index[f'did:dkg:context-graph:{context_graph}/assertion/{author}/{name}'].rows,
            before_seal=before[f'did:dkg:context-graph:{context_graph}/assertion/{author}/{name}'].rows,
            current=index[f'urn:dkg:assertion:{context_graph}:{author}:{name}'],
            before_lifecycle=before[f'urn:dkg:assertion:{context_graph}:{author}:{name}'],
            graph_proof=graph_proofs[name],
            inventory=inventory_by_name.get(name, ()),
            catalog_occurrences=catalog_counts[name],
        )
        for name in names
    ]


def reduce_share_cohort(shares, counts, injected_labels):
    return {
        'requests': len(shares),
        'httpStatuses': dict(Counter(str(row['status']) for row in shares)),
        'natural': {
            'denominator': counts['natural'],
            'http200': sum(row['status'] == 200 for row in shares if row['label'] not in injected_labels),
        },
        'injected': {
            'denominator': counts['injected'],
            'results': [row for row in shares if row['label'] in injected_labels],
        },
    }


def reduce_publication_cohort(admissions, jobs, *, identity, expected, protocol):
    finalized = [job['timestamps'] for job in jobs if job['status'] == 'finalized']
    latencies = sorted(job['finalizedAt'] - job['acceptedAt'] for job in finalized)

    def percentile(fraction):
        return latencies[ceil(len(latencies) * fraction) - 1] if latencies else None

    result = {
        'identity': identity,
        'admissions': len(admissions),
        'admitted': sum(row['status'] == 202 for row in admissions),
        'states': dict(Counter(job['status'] for job in jobs)),
        'latencyP50Ms': percentile(.5),
        'latencyP90Ms': percentile(.9),
    }
    if latencies and len(latencies) == expected:
        start = datetime.fromisoformat(protocol['startedAt'].replace('Z', '+00:00')).timestamp() * 1000
        duration = max(job['finalizedAt'] for job in finalized) - start
        result.update(fullCohortMakespanMs=duration, fullCohortPerSecond=expected * 1000 / duration)
    return result


def reduce_coverage(names, expected, coordinates):
    occurrences = Counter(coordinates)
    return {
        'actual': sum(occurrences.values()),
        'expected': expected,
        'missing': sorted(set(names) - occurrences.keys()),
        'extra': sorted(occurrences.keys() - set(names)),
        'duplicates': [name for name, count in occurrences.items() if count != 1],
    }
