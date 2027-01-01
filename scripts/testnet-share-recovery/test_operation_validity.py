import json
import unittest
from unittest.mock import patch

from metadata_evidence import subject_evidence, preserves_original_operation
from verify import valid_operation_pairs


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
        invalid = [subject_evidence(rows) for rows in ([], old[:1], old + old[:1], mismatch, malformed)]
        original, replacement = subject_evidence(old), subject_evidence(new)
        valid = valid_operation_pairs({'a': original, 'b': replacement}, dict(enumerate(invalid)))
        self.assertEqual(valid, {original.pair, replacement.pair})
        for bad in invalid:
            self.assertNotIn(bad.pair, valid)
        self.assertTrue(preserves_original_operation(subject_evidence([]), replacement, valid))
        self.assertTrue(preserves_original_operation(original, subject_evidence(old[::-1]), valid))
        self.assertFalse(preserves_original_operation(original, replacement, valid))
        self.assertFalse(preserves_original_operation(invalid[-1], invalid[-1], valid))

    def test_publisher_accepts_json_integers_written_with_a_decimal_point(self):
        whole, fractional = record(timestamp=1.0), record(timestamp=1.5)
        self.assertIn('"timestampMs": 1.0', whole[1]['o']['value'])
        a, b = subject_evidence(whole), subject_evidence(fractional)
        self.assertEqual(valid_operation_pairs({'a': a, 'b': b}), {a.pair})

    def test_id_size_boundary(self):
        limit, large = record('x' * 256), record('x' * 257)
        a, b = subject_evidence(limit), subject_evidence(large)
        self.assertEqual(valid_operation_pairs({'a': a, 'b': b}), {a.pair})

    def test_matching_but_malformed_ids_do_not_prove_recovery(self):
        for operation in ('/invalid', 'bad id', '', 'x' * 257):
            rows = subject_evidence(record(operation))
            valid = valid_operation_pairs({'a': rows})
            self.assertFalse(valid)
            self.assertFalse(preserves_original_operation(rows, rows, valid))

    @patch('verify.subprocess.run')
    def test_partial_or_untyped_verdicts_are_not_accepted(self, run):
        for response in ('[]', '[1]', '[true,false]'):
            run.return_value.stdout = response
            with self.assertRaises(ValueError):
                valid_operation_pairs({'a': subject_evidence(record())})
