import hashlib
import hmac
import importlib.util
from pathlib import Path
import unittest


module_path = Path(__file__).resolve().parents[1] / 'node-ip-proof-agent.py'
spec = importlib.util.spec_from_file_location('node_ip_proof_agent', module_path)
agent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(agent)


class NodeIpProofTests(unittest.TestCase):
    def setUp(self):
        self.node = '01234567-89ab-cdef-0123-456789abcdef'
        self.ip = '45.131.213.39'
        self.token = 'a' * 64
        self.request = {'nodeUuid': self.node, 'ip': self.ip, 'nonce': 'b' * 64}

    def test_valid_proof_is_bound_to_node_ip_and_nonce(self):
        result = agent.answer(self.request, self.ip, self.node, self.token, {self.ip})
        expected = hmac.new(
            self.token.encode(),
            f'{self.node}:{self.ip}:{self.request["nonce"]}'.encode(),
            hashlib.sha256,
        ).hexdigest()
        self.assertEqual(result, {'proof': expected})

    def test_does_not_prove_a_different_node_or_destination(self):
        self.assertIn('error', agent.answer(self.request, self.ip, 'other-node', self.token, {self.ip}))
        self.assertIn('error', agent.answer(self.request, '45.131.213.40', self.node, self.token, {self.ip}))

    def test_does_not_prove_unassigned_ip(self):
        self.assertIn('error', agent.answer(self.request, self.ip, self.node, self.token, set()))

    def test_rejects_malformed_nonce(self):
        self.request['nonce'] = 'xyz'
        self.assertIn('error', agent.answer(self.request, self.ip, self.node, self.token, {self.ip}))


if __name__ == '__main__':
    unittest.main()
