"""Run directly with Python 3 to exercise the hook via its public stdin/stdout."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


HOOK = Path(__file__).with_name("claude_asset_review.py")


class AssetReviewTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name) / "game project"
        self.assets = self.root / "assets"
        self.assets.mkdir(parents=True)
        self.event = {"hook_event_name": "PostToolUse", "tool_name": "Edit"}

    def send(self, payload, project=None):
        data = payload if isinstance(payload, str) else json.dumps(payload)
        env = dict(os.environ, CLAUDE_PROJECT_DIR=str(self.root if project is None else project))
        response = subprocess.run([sys.executable, str(HOOK)], input=data, text=True,
                                  env=env, capture_output=True, check=True)
        self.assertEqual(response.stderr, "")
        if not response.stdout:
            return ""
        output = json.loads(response.stdout)["hookSpecificOutput"]
        self.assertEqual(output["hookEventName"], "PostToolUse")
        return output["additionalContext"]

    def test_editing_tools(self):
        for tool, ext, hint in [("Edit", "scene", "场景"), ("Write", "meta", "UUID"),
                                ("MultiEdit", "prefab", "Prefab")]:
            event = dict(self.event, tool_name=tool, tool_input={"file_path": str(self.assets / ("A." + ext))})
            self.assertIn(hint, self.send(event))
            self.assertEqual(self.send(event, project=""), "")

    def test_batch_merges_only_relevant_files(self):
        paths = [str(self.assets / name) for name in ("X.scene", "Y.scene", "X.meta", "X.ts")]
        paths.append(str(self.root / "outside.prefab"))
        result = self.send(dict(self.event, tool_name="Bash",
                                tool_response={"bashEditDiff": {"changedFiles": paths}}))
        self.assertEqual(result.count("重新打开场景"), 1)
        self.assertIn("UUID", result)
        self.assertNotIn("Prefab", result)

    def test_unrelated_or_incomplete_events(self):
        inp = {"file_path": str(self.assets / "X.scene")}
        for payload in ("", "{", "[]", {}, dict(self.event, tool_input={}),
                        dict(self.event, tool_name="Read", tool_input=inp),
                        dict(self.event, tool_name="Bash", tool_input=inp),
                        dict(self.event, hook_event_name="PostToolUseFailure", tool_input=inp),
                        dict(self.event, tool_input=inp, tool_response="failed")):
            self.assertEqual(self.send(payload), "")

    def test_project_boundary(self):
        external = self.root.parent / "other"
        external.mkdir()
        (self.assets / "link").symlink_to(external, target_is_directory=True)
        for path in [external / "X.scene", self.assets / "link" / "X.scene",
                     self.assets / ".." / "X.meta", self.assets / "X.js", "assets/X.scene"]:
            self.assertEqual(self.send(dict(self.event, tool_input={"file_path": str(path)})), "")


if __name__ == "__main__":
    unittest.main()
