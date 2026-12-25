import json
import unittest

import switch_channel


class SwitchChannelPayloadTests(unittest.TestCase):
    def sample(self):
        return {
            "id": 1,
            "type": 57,
            "status": 1,
            "name": "ChatGPT-Codex-Pool",
            "base_url": "http://172.18.0.1:18082",
            "models": "gpt-5.6-sol,gpt-6.1-sol",
            "model_mapping": "",
            "param_override": '{"operations":[{"path":"top_p","mode":"delete"}]}',
            "header_override": "",
            "setting": '{"proxy":""}',
            "settings": "{}",
            "group": "default",
            "key": "SHOULD_NEVER_BE_SENT_OAUTH_JSON",
            "unknown_col": "ignore_me",
        }

    def test_build_payload_never_contains_key(self):
        for mode in ("shim", "rollback"):
            out = switch_channel.build_payload(self.sample(), mode)
            self.assertNotIn("key", out)
            self.assertNotIn("status", out)
            self.assertNotIn("unknown_col", out)
            self.assertEqual(out["param_override"], self.sample()["param_override"])
            self.assertEqual(out["models"], "gpt-5.6-sol,gpt-6.1-sol")

    def test_shim_header_override_7_entries(self):
        out = switch_channel.build_payload(self.sample(), "shim")
        self.assertEqual(out["base_url"], "http://172.18.0.1:18083")
        ho = json.loads(out["header_override"])
        self.assertEqual(len(ho), 7)
        self.assertEqual(ho["X-Pool-Client-Originator"], "{client_header:originator}")
        self.assertEqual(ho["X-Pool-Client-Responses-Lite"], "{client_header:x-openai-internal-codex-responses-lite}")
        for k, v in ho.items():
            self.assertTrue(k.startswith("X-Pool-Client-"))
            self.assertTrue(v.startswith("{client_header:") and v.endswith("}"))

    def test_rollback_atomic_payload(self):
        out = switch_channel.build_payload(self.sample(), "rollback")
        self.assertEqual(out["base_url"], "http://172.18.0.1:18082")
        self.assertEqual(out["header_override"], "")
        self.assertNotIn("key", out)

    def test_invalid_mode_raises(self):
        with self.assertRaises(ValueError):
            switch_channel.build_payload(self.sample(), "bogus")


if __name__ == "__main__":
    unittest.main()
