import json
import unittest
from unittest.mock import patch

from metadata_evidence import subject_evidence, preserves_original_operation as preserves
from verify import valid_operation_pairs as validate


def valid_operation_pairs(*indexes):
    return validate(*({s: subject_evidence(rows) for s, rows in index.items()} for index in indexes))


def operation_pair(rows):
    return subject_evidence(rows).pair


def preserves_original_operation(before, after, valid):
    return preserves(subject_evidence(before), subject_evidence(after), valid)


def record(operation='op1', timestamp=1):
    def row(name, text):
        return {'g': {'type': 'uri', 'value': 'urn:g'}, 's': {'type': 'uri', 'value': 'urn:s'},
                'p': {'type': 'uri', 'value': 'http://dkg.io/ontology/' + name},
                'o': {'type': 'literal', 'value': text}}
    return [row('shareOperationId', operation), row('promoteOperationIntent', json.dumps({
        'version': 1, 'operationId': operation, 'timestampMs': timestamp, 'accessPolicy': 'public',
        'allowedPeers': [], 'confirmationRequired': False,
    }))]


class OperationEvidence(unittest.TestCase):
    def test_identity_is_separate_from_codec_validity(self):
        old, new, mismatch, malformed = record(), record('op2'), record(), record()
        mismatch[0]['o']['value'] = 'op3'
        malformed[1]['o']['value'] = '{'
        valid = valid_operation_pairs({'a': old, 'b': new}, {'a': mismatch, 'b': malformed})
        self.assertEqual(valid, {operation_pair(old), operation_pair(new)})
        for bad in [[], old[:1], old + old[:1], mismatch, malformed]:
            self.assertNotIn(operation_pair(bad), valid)
        self.assertTrue(preserves_original_operation([], new, valid))
        self.assertTrue(preserves_original_operation(old, old[::-1], valid))
        self.assertFalse(preserves_original_operation(old, new, valid))
        self.assertFalse(preserves_original_operation(malformed, malformed, valid))

    def test_publisher_accepts_json_integers_written_with_a_decimal_point(self):
        whole, fractional = record(timestamp=1.0), record(timestamp=1.5)
        self.assertIn('"timestampMs": 1.0', whole[1]['o']['value'])
        self.assertEqual(valid_operation_pairs({'a': whole, 'b': fractional}), {operation_pair(whole)})

    def test_id_size_boundary(self):
        limit, large = record('x' * 256), record('x' * 257)
        self.assertEqual(valid_operation_pairs({'a': limit, 'b': large}), {operation_pair(limit)})

    def test_matching_but_malformed_ids_do_not_prove_recovery(self):
        for operation in ('/invalid', 'bad id', '', 'x' * 257):
            rows = record(operation)
            valid = valid_operation_pairs({'a': rows})
            self.assertFalse(valid)
            self.assertFalse(preserves_original_operation(rows, rows, valid))

    @patch('verify.subprocess.run')
    def test_partial_or_untyped_verdicts_are_not_accepted(self, run):
        for response in ('[]', '[1]', '[true,false]'):
            run.return_value.stdout = response
            with self.assertRaises(ValueError):
                valid_operation_pairs({'a': record()})
