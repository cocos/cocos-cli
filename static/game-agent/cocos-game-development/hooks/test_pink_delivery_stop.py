import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

import pink_delivery_stop as hook


class PinKDeliveryStopTest(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name).resolve()
        self.game = self.root / "Game With Spaces"
        self.game.mkdir()
        (self.game / "assets").mkdir()
        (self.game / "package.json").write_text("{}", encoding="utf-8")
        self.source = "a" * 64
        self.passed = False
        self.calls = []

    def verifier(self, project, operation):
        self.assertEqual(self.game, project)
        self.calls.append(operation)
        return self.source if operation == "fingerprint" else self.passed

    def event(self, event, session="first", **kwargs):
        doc = {"hook_event_name": event, "cwd": str(self.game), "session_id": session, **kwargs}
        return hook.handle(doc, self.game, self.verifier)

    def test_read_only_request_and_multiple_stop_hooks(self):
        self.assertEqual({}, self.event("UserPromptSubmit"))
        self.assertEqual({}, self.event("Stop"))
        self.assertEqual({}, self.event("Stop", stop_hook_active=True))
        self.source = "b" * 64  # edit between completed requests
        self.assertEqual({}, self.event("UserPromptSubmit"))
        self.assertEqual({}, self.event("Stop"))
        self.assertNotIn("status", self.calls)

    def test_changed_game_gets_one_retry_then_visible_abort(self):
        self.event("UserPromptSubmit")
        self.source = "b" * 64
        output = self.event("Stop", stop_hook_active=True)  # another hook already continued
        decision = output["hookSpecificOutput"]
        self.assertEqual(("Stop", "block"), (decision["hookEventName"], decision["decision"]))
        self.assertTrue(decision["reason"])
        self.assertFalse(self.event("Stop", stop_hook_active=True)["continue"])
        self.event("UserPromptSubmit")
        self.assertEqual("block", self.event("Stop")["hookSpecificOutput"]["decision"])
        self.passed = True
        self.assertEqual({}, self.event("Stop", stop_hook_active=True))

    def test_sessions_and_prompts_cannot_overwrite_open_baseline(self):
        self.event("UserPromptSubmit", session="../secret", prompt="private conversation")
        self.source = "c" * 64
        self.event("UserPromptSubmit", session="../secret")
        self.event("UserPromptSubmit", session="other")
        self.assertEqual({}, self.event("Stop", session="other"))
        self.assertIn("hookSpecificOutput", self.event("Stop", session="../secret"))
        state = self.game / "temp" / "cocos-playtest-hooks.sqlite3"
        with sqlite3.connect(state) as db:
            ids = [r[0] for r in db.execute("SELECT id FROM sessions")]
        self.assertEqual([64, 64], sorted(map(len, ids)))
        self.assertNotIn(b"secret", state.read_bytes())
        self.assertNotIn(b"private conversation", state.read_bytes())

    def test_foreign_events_missing_baseline_and_symlink(self):
        self.assertEqual({}, self.event("SubagentStop"))
        self.assertFalse(self.event("Stop")["continue"])
        self.assertFalse(self.event("Stop", cwd=str(self.root))["continue"])
        other = self.root / "outside"
        other.mkdir()
        other_game = self.root / "othergame"
        other_game.mkdir()
        (other_game / "package.json").write_text("{}", encoding="utf-8")
        (other_game / "assets").mkdir()
        (other_game / "temp").symlink_to(other, target_is_directory=True)
        event = {"hook_event_name": "UserPromptSubmit", "session_id": "x", "cwd": str(other_game)}
        self.assertEqual("block", hook.handle(event, other_game, self.verifier)["decision"])
        self.assertEqual([], list(other.iterdir()))

    def test_real_gate_process_and_malformed_input(self):
        template = Path(hook.__file__).with_name("pink-shooter-hooks.json")
        hooks = json.loads(template.read_text(encoding="utf-8"))["hooks"]
        self.assertEqual({"UserPromptSubmit", "Stop"}, set(hooks))
        program = [sys.executable, hook.__file__]

        def run(raw):
            return subprocess.run(program, cwd=self.game, input=raw, capture_output=True, check=True).stdout

        def send(name):
            return json.loads(run(json.dumps({"hook_event_name": name, "session_id": "live",
                                              "cwd": str(self.game)}).encode()))

        self.assertEqual({}, send("UserPromptSubmit"))
        (self.game / "assets" / "player.ts").write_text("export const hp = 90;", encoding="utf-8")
        self.assertEqual("block", send("Stop")["hookSpecificOutput"]["decision"])
        self.assertFalse(send("Stop")["continue"])
        for raw in (b"", b"{", b"x" * (hook.MAX_INPUT + 1)):
            self.assertFalse(json.loads(run(raw))["continue"])


if __name__ == "__main__":
    unittest.main()
