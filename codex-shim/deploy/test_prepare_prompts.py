import unittest

import prepare_prompts


class PreparePromptsTests(unittest.TestCase):
    def test_extract_version_from_tag(self):
        self.assertEqual(prepare_prompts.extract_version_from_tag("rust-v0.180.0"), "0.180.0")
        self.assertEqual(prepare_prompts.extract_version_from_tag("v0.91.2"), "0.91.2")
        self.assertEqual(prepare_prompts.extract_version_from_tag("0.180.0"), "0.180.0")
        with self.assertRaises(ValueError):
            prepare_prompts.extract_version_from_tag("nightly-build")

    def test_build_cache_json_filters(self):
        models = []
        for i in range(10):
            t = f"You are Codex template {i}"
            if i == 1:
                t = "prose URL example plugin://{{plugin_id}} and app://{{connector_id}}"
            elif i == 2:
                t = "   "
            models.append({"slug": f"m-{i}", "model_messages": {"instructions_template": t}})
        # 9 valid out of 10 (only whitespace empty excluded)
        cache = prepare_prompts.build_cache_json({"models": models}, "0.180.0", "m-0")
        self.assertEqual(cache["client_version"], "0.180.0")
        self.assertEqual(cache["default_template_slug"], "m-0")
        self.assertEqual(len(cache["templates"]), 9)
        self.assertIn("m-1", cache["templates"])
        self.assertNotIn("m-2", cache["templates"])
        self.assertGreater(cache["fetched_at"], 0)

    def test_build_cache_json_rejects_fewer_than_8(self):
        models = [{"slug": f"m-{i}", "model_messages": {"instructions_template": "t"}} for i in range(5)]
        with self.assertRaises(ValueError):
            prepare_prompts.build_cache_json({"models": models}, "0.180.0", "m-0")


if __name__ == "__main__":
    unittest.main()
