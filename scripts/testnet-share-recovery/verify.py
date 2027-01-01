"""Read-only full-denominator evidence reduction; never repairs a failed operation."""

import json
from pathlib import Path
import subprocess
import sys

from campaign_manifest import campaign_counts, load_campaign
from metadata_evidence import index_authoritative_metadata, subject_evidence
from payload_evidence import audit_graphs
from publication_evidence import validate_publication_cohort
from scope_evidence import load_scope_evidence
from share_evidence_reducers import (
    property_values, reduce_assets, reduce_coverage, reduce_publication_cohort, reduce_share_cohort,
)


def read_json(path):
    return json.loads(path.read_text())


def valid_operation_pairs(*indexes):
    """Ask the publisher codec once per capture. Reducers perform no I/O."""
    pairs = list(dict.fromkeys(item.pair for index in indexes for item in index.values()
                               if item.pair is not None))
    if not pairs:
        return frozenset()
    codec = Path(__file__).with_name('operation-validity.mjs')
    result = subprocess.run(['node', str(codec)], input=json.dumps(pairs), text=True,
                            capture_output=True, check=True, timeout=60)
    evidence = json.loads(result.stdout)
    if (not isinstance(evidence, list) or len(evidence) != len(pairs)
            or any(type(flag) is not bool for flag in evidence)):
        raise ValueError('Incomplete publisher operation validity evidence')
    return frozenset(pair for pair, valid in zip(pairs, evidence) if valid)


def main(arm, label):
    root = Path('.tmp/2963/evidence') / arm
    end = root / label
    rdf = read_json(end / 'rdf.json')['results']['bindings']
    pre = read_json(root / 'pre-workload/rdf.json')['results']['bindings']
    campaign = load_campaign(arm)
    counts = campaign_counts(campaign)
    names = campaign['cohorts']['initial'] + campaign['cohorts']['shares']
    published = set(campaign['cohorts']['publications'])
    cg, author = campaign['contextGraphId'], campaign['author']
    metadata_graph = f'did:dkg:context-graph:{cg}/_meta'
    index = index_authoritative_metadata(rdf, metadata_graph)
    before = index_authoritative_metadata(pre, metadata_graph)
    coordinates = {
        name: property_values(before[f'did:dkg:context-graph:{cg}/assertion/{author}/{name}'], 'kaUal')[0]
        for name in names
    }

    inventory_scope = load_scope_evidence(campaign, end)
    inventory = inventory_scope.pop('rows')
    catalog = inventory_scope.pop('catalogRows')
    jobs = read_json(end / '-api-publisher-jobs.json')['value']['jobs']
    admissions = read_json(root / 'publication-admissions.json')
    publication_identity = validate_publication_cohort(campaign, admissions, jobs, read_json(root / 'seal-proof.json'))
    graph_audit = audit_graphs(
        rdf, cg, arm, coordinates, published, read_json(root / 'context-graph.json')['value']['onChainId'],
        campaign['triplesPerAsset'],
    )
    def lifecycle_evidence(rows):
        return {name: subject_evidence(rows[f'urn:dkg:assertion:{cg}:{author}:{name}']) for name in names}

    current = lifecycle_evidence(index)
    previous = lifecycle_evidence(before)
    assets = reduce_assets(
        names, context_graph=cg, author=author, published=published, index=index, before=before,
        current=current, previous=previous, valid_pairs=valid_operation_pairs(current, previous),
        graph_proofs=graph_audit['assets'], inventory=inventory, catalog=catalog,
    )
    summary = {
        'arm': arm,
        'snapshot': label,
        **reduce_share_cohort(
            read_json(root / 'synchronous-shares.json'), counts, {f"share:{fault['name']}" for fault in campaign['faults']},
        ),
        'publications': reduce_publication_cohort(
            admissions, jobs, identity=publication_identity, expected=counts['publications'],
            protocol=read_json(root / 'protocol.json'),
        ),
        'inventory': {
            'scope': inventory_scope,
            **reduce_coverage(names, counts['main'], (row['assertion_coordinate'] for row in inventory)),
        },
        'catalog': reduce_coverage(names, counts['main'], (row['assertionCoordinate'] for row in catalog)),
        'sealChanged': [asset['name'] for asset in assets if not asset['sealUnchanged']],
        'missingLifecycle': [asset['name'] for asset in assets if not asset['state']],
        'lifecycleErrors': [asset['name'] for asset in assets if not asset['lifecycleComplete']],
        'operationErrors': [
            asset['name'] for asset in assets
            if (asset['inventoryOccurrences'] > 0 and not asset['inventoryOperationValid'])
            or not asset['originalOperationPreserved']
            or (asset['lifecycleComplete'] and not asset['finalOperationValid'])
        ],
        'manualRepairs': 0,
        'assets': assets,
        'graphAudit': {key: value for key, value in graph_audit.items() if key != 'assets'},
        'contentErrors': [
            asset['name'] for asset in assets
            if not asset['requiredGraphPresent'] or not all(asset['exactContentByGraph'].values())
            or (asset['lifecycleComplete'] and not asset['wmEmpty'])
        ],
    }
    (root / 'verification.json').write_text(json.dumps(summary, indent=2))
    print(json.dumps({key: value for key, value in summary.items() if key not in ['assets', 'injected']}, indent=2))
    return 0 if publication_identity['valid'] and inventory_scope['valid'] else 1


if __name__ == '__main__':
    sys.exit(main(*sys.argv[1:3]))
