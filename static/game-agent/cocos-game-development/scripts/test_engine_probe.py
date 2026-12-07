"""Contract checks for the runtime observations accepted by engine_update.py."""
import copy
import json
import sys
import unittest

sys.dont_write_bytecode = True
from engine_probe import MAX_BYTES, MAX_CAPABILITIES, normalize_probe


def tool(name):
    return {'name': name, 'title': 'Query', 'description': 'Read current value',
            'inputSchema': {'type': 'object', 'properties': {
                'id': {'type': 'string'}, 'opts': {'type': 'object', 'required': ['y', 'x']}},
                'required': ['opts', 'id']},
            'outputSchema': {'type': 'object', 'properties': {'code': {'type': 'number'}}},
            'annotations': {'readOnlyHint': True}, 'execution': {'taskSupport': 'optional'},
            '_meta': {'binding': 'project'}}


class RuntimeProbeTest(unittest.TestCase):
    def test_order_and_transport_metadata(self):
        a, b = tool('scene-query'), tool('particle.speed')
        raw = {'tools': [a, b], '_meta': {'request': '1'}}
        original = copy.deepcopy(raw)
        saved = normalize_probe('mcp', raw)
        self.assertEqual(raw, original)
        a['inputSchema']['required'].reverse()
        a['inputSchema']['properties']['opts']['required'].reverse()
        a['icons'] = [{'src': 'data:image/png;base64,abc'}]
        envelope = {'jsonrpc': '2.0', 'id': 'another-session', 'result': {'tools': [b, a], 'nextCursor': None}}
        # Compare serialization too. Key ordering is stable even without sort_keys in the caller.
        self.assertEqual(json.dumps(saved), json.dumps(normalize_probe('mcp', envelope)))
        self.assertEqual(['particle.speed', 'scene-query'], list(saved))
        self.assertEqual({'binding': 'project'}, saved['scene-query']['_meta'])

    def test_exact_changes_and_positional_data(self):
        a, b = tool('a'), tool('b')
        a['inputSchema']['prefixItems'] = [{'type': 'string'}, {'type': 'integer'}]
        a['inputSchema']['default'] = {'required': ['b', 'a']}
        old = normalize_probe('mcp', {'tools': [a, b]})
        for field in ('description', 'outputSchema', 'annotations', 'execution', '_meta'):
            with self.subTest(field=field):
                changed = copy.deepcopy(a)
                del changed[field]
                self.assertNotEqual(old['a'], normalize_probe('mcp', {'tools': [changed]})['a'])
        a['inputSchema']['prefixItems'].reverse()
        changed = normalize_probe('mcp', {'tools': [a, b]})
        self.assertEqual(['a'], [key for key in old if changed[key] != old[key]])
        self.assertEqual(['b', 'a'], changed['a']['inputSchema']['default']['required'])
        self.assertEqual({}, normalize_probe('mcp', {'tools': []}))

    def test_reject_incomplete_failed_duplicate_and_malformed_mcp(self):
        a = tool('known')
        cases = [{'tools': [a], 'nextCursor': 'continue'}, {'tools': [a], 'nextCursor': ''},
                 {'tools': [a, a]}, {'result': {'tools': [a]}},
                 {'jsonrpc': '2.0', 'id': 42, 'error': {'code': -1}},
                 {'jsonrpc': '2.0', 'id': 42, 'result': {'tools': [a]}, 'error': {}},
                 {'jsonrpc': '2.0', 'id': True, 'result': {'tools': [a]}},
                 {'tools': [{'name': 'known'}]}, {'tools': [{'name': 'known', 'inputSchema': []}]},
                 {'tools': ['known']}, {'tools': {}}, [], {}]
        for case in cases:
            with self.subTest(case=case), self.assertRaises(ValueError):
                normalize_probe('mcp', case)

    def test_machine_names_paths_reserved_and_generic_values(self):
        values = {'gfx::Device': {'maxSize': 2048}, 'VK_KHR_8bit_storage': True,
                  '@vendor.feature-1': None, 'backend+QA': [1, False, 'tested']}
        self.assertEqual(values, normalize_probe('gfx', values))
        self.assertEqual({}, normalize_probe('profiler', {}))
        for name in ('', '.', '..', '/abs', '../outside', 'foo/bar', 'foo\\bar', 'C:outside', 'a\n',
                     '%2e%2e', '@target', 'n' * 129):
            with self.subTest(name=name), self.assertRaises(ValueError):
                normalize_probe('gfx', {name: 0})
            with self.subTest(name=name), self.assertRaises(ValueError):
                normalize_probe('mcp', {'tools': [tool(name)]})

    def test_json_size_depth_validity_and_count(self):
        victims = [{'feature': float('nan')}, {'feature': float('inf')}, {'feature': {'wrong'}},
                   {'feature': {2: 'wrong'}}, {'feature': 'z' * MAX_BYTES},
                   {str(i): None for i in range(MAX_CAPABILITIES + 1)}]
        nested = {}
        nested['child'] = nested
        for data in [nested, *victims]:
            with self.assertRaises(ValueError):
                normalize_probe('gfx', data)
        with self.assertRaises(ValueError):
            normalize_probe('unknown-area', {})


if __name__ == '__main__':
    unittest.main()
