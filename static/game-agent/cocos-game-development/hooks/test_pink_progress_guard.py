import concurrent.futures
import os
import sqlite3
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import pink_progress_guard as guard


class ProgressGuardTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        assets = self.root / "assets"
        assets.mkdir()
        (self.root / "package.json").write_text("{}")
        self.script = assets / "Game.ts"
        self.script.write_text("const tokenFromSource = 1;\n")
        self.index = 0

    def fire(self, event, session="test-session", now=10, **extra):
        return guard.handle(dict(hook_event_name=event, cwd=str(self.root), session_id=session, **extra),
                            self.root, now=now)

    def submit(self, session="test-session", now=10):
        self.assertEqual(self.fire("UserPromptSubmit", session, now, prompt="privatePromptText"), {})

    def event(self, event, call, data=None, session="test-session", now=10, **extra):
        if data is None:
            data = dict(filePath=str(self.script), startLine=1, endLine=50)
        return self.fire(event, session, now, tool_name="read_file", tool_use_id=call, tool_input=data, **extra)

    def read(self, data=None, session="test-session", now=10):
        self.index += 1
        call = str(self.index)
        result = self.event("PreToolUse", call, data, session, now)
        if not result:
            self.event("PostToolUse", call, data, session, now, tool_response="")
        return result

    def expect_denial(self, result):
        self.assertEqual(result, {"hookSpecificOutput": {"hookEventName": "PreToolUse",
                         "permissionDecision": "deny", "permissionDecisionReason": guard.REASON}})

    def numbered_script(self, count=450):
        self.script.write_text("".join(f"const line{number} = {number};\n" for number in range(1, count+1)))

    def lines(self, start, end):
        return {"filePath": "assets/Game.ts", "startLine": start, "endLine": end}

    def expect_covered(self, result):
        self.assertEqual(result, {"hookSpecificOutput": {"hookEventName": "PreToolUse",
                         "permissionDecision": "deny", "permissionDecisionReason": guard.COVERED_REASON}})

    def test_completed_union_then_one_review_across_preview_delay(self):
        self.numbered_script()
        self.submit()
        self.assertEqual(self.read(self.lines(1, 150), now=10), {})
        self.assertEqual(self.read(self.lines(151, 250), now=40), {})
        self.assertEqual(self.read(self.lines(130, 180), now=300), {})
        for start, end in [(150, 180), (130, 175), (85, 130), (55, 130), (30, 55), (1, 30)]:
            self.expect_covered(self.read(self.lines(start, end), now=315))
        self.assertEqual(self.read(self.lines(245, 251), now=320), {})
        self.expect_covered(self.read(self.lines(249, 251), now=321))
        # Denials and reads contributing genuine new lines do not reset this window.
        self.assertEqual(self.read(self.lines(20, 40), now=390), {})
        self.expect_covered(self.read(self.lines(45, 50), now=392))

    def test_gap_and_stale_evidence_are_not_credited(self):
        self.numbered_script()
        self.submit()
        self.read(self.lines(1, 100), now=10)
        self.read(self.lines(102, 210), now=10)
        self.read(self.lines(2, 20), now=15)
        self.assertEqual(self.read(self.lines(90, 110), now=80), {})
        self.expect_covered(self.read(self.lines(95, 105), now=81))
        # Start a new grace near evidence expiry, then the old exclusive prefix expires.
        self.assertEqual(self.read(self.lines(100, 105), now=605), {})
        self.assertEqual(self.read(self.lines(1, 8), now=611), {})

    def test_changed_version_sessions_new_submission_and_failed_grace(self):
        self.numbered_script()
        self.submit()
        self.read(self.lines(1, 150))
        self.event("PreToolUse", "bad-review", self.lines(10, 20))
        self.event("PostToolUse", "bad-review", self.lines(10, 20), tool_response="unknown failure")
        self.assertEqual(self.read(self.lines(20, 30)), {})
        self.expect_covered(self.read(self.lines(15, 25)))
        self.submit("another")
        self.assertEqual(self.read(self.lines(15, 25), session="another"), {})
        self.script.write_text(self.script.read_text() + "const added = true;\n")
        self.assertEqual(self.read(self.lines(15, 25)), {})
        self.submit()
        self.assertEqual(self.read(self.lines(15, 25)), {})

    def test_skip_offset_wide_ranges_extra_lines_and_truncated_long_lines(self):
        self.numbered_script()
        self.submit()
        self.read(self.lines(1, 301))
        self.read({"filePath": "assets/Game.ts", "offset": 1, "limit": 300})
        self.read(self.lines(1, 12))
        self.read(self.lines(2, 10))
        self.assertEqual(self.read(self.lines(240, 260)), {})
        self.assertEqual(self.read({"filePath": "assets/Game.ts", "offset": 2, "limit": 8}), {})
        # A long UTF-16 line is truncated by PinK, so the surrounding read is not coverage evidence.
        self.script.write_text("one\n" + "😀" * 1001 + "\nthree\nfour\n")
        self.read(self.lines(1, 4))
        self.read(self.lines(3, 4))
        self.read(self.lines(3, 3))
        self.assertEqual(self.read(self.lines(1, 2)), {})
        self.assertEqual(self.read(self.lines(4, 90)), {})
        self.assertEqual(self.read(self.lines(5, 80)), {})

    def test_parallel_first_reads_do_not_spend_the_later_review(self):
        self.numbered_script()
        self.submit()
        wide, narrow = self.lines(1, 150), self.lines(5, 100)
        self.assertEqual(self.event("PreToolUse", "wide", wide), {})
        self.assertEqual(self.event("PreToolUse", "narrow", narrow), {})
        self.event("PostToolUse", "wide", wide, tool_response="")
        self.event("PostToolUse", "narrow", narrow, tool_response="")
        self.assertEqual(self.read(self.lines(25, 32)), {})
        self.expect_covered(self.read(self.lines(31, 40)))

    def test_existing_database_retains_exact_counters_across_upgrade(self):
        self.submit()
        self.read()
        self.read()
        db = sqlite3.connect(self.root / "temp" / guard.DATABASE)
        try:
            with db:
                db.execute("DROP TABLE intervals")
        finally:
            db.close()
        self.expect_denial(self.read())

    def test_exact_native_payload_full_window_blocks_loop_and_keeps_privacy(self):
        self.submit()
        self.assertEqual(self.read(), {})
        self.assertEqual(self.read(), {})
        for i in range(38):
            self.expect_denial(self.read(now=10 + i * 2))
        self.expect_denial(self.read(now=10 + guard.WINDOW_SECONDS - 1))
        self.assertEqual(self.read(now=10 + guard.WINDOW_SECONDS), {})
        raw = (self.root / "temp" / guard.DATABASE).read_bytes()
        for value in (b"privatePromptText", b"test-session", b"Game.ts", b"tokenFromSource"):
            self.assertNotIn(value, raw)

    def test_changed_bytes_even_with_restored_mtime(self):
        self.submit()
        self.read()
        self.read()
        saved = self.script.stat()
        self.script.write_text("const tokenFromSource = 2;\n")
        os.utime(self.script, ns=(saved.st_atime_ns, saved.st_mtime_ns))
        self.assertEqual(self.read(), {})
        self.assertEqual(self.read(), {})
        self.expect_denial(self.read())

    def test_distinct_path_overlapping_chunks_and_native_offset_ranges(self):
        self.submit()
        self.read()
        self.read()
        for begin in (50, 100, 150, 200, 250, 300, 350):
            self.assertEqual(self.read(dict(filePath="assets/Game.ts", startLine=begin, endLine=begin+50)), {})
        second = self.script.with_name("Other.ts")
        second.write_bytes(self.script.read_bytes())
        self.assertEqual(self.read(dict(filePath=str(second), startLine=1, endLine=50)), {})
        data = {"filePath": "assets/Game.ts", "offset": 1, "limit": 50}
        self.assertEqual(self.read(data), {})
        self.assertEqual(self.read(data), {})
        self.expect_denial(self.read(data))
        self.assertEqual(self.read(dict(filePath=str(self.script), limit=49)), {})

    def test_submission_isolation_and_late_post(self):
        self.submit()
        self.submit("second")
        self.read()
        self.read()
        self.expect_denial(self.read())
        self.assertEqual(self.read(session="second"), {})
        self.event("PreToolUse", "in-flight", session="second")
        self.submit("second")
        self.event("PostToolUse", "in-flight", session="second", tool_response="")
        self.assertEqual(self.read(session="second"), {})
        self.assertEqual(self.read(session="second"), {})
        self.expect_denial(self.read(session="second"))
        self.expect_denial(self.read())

    def test_unmatched_missing_failed_repeated_posts(self):
        self.assertEqual(self.read(), {})
        self.assertFalse((self.root / "temp").exists())
        self.submit()
        self.event("PostToolUse", "unknown", tool_response="")
        for i in ("1a", "1b", "1c"):
            self.event("PreToolUse", i)
        self.event("PostToolUse", "1a", tool_response="unrecognized text")
        self.event("PostToolUse", "1b")
        self.event("PostToolUse", "1c", tool_response="")
        self.event("PostToolUse", "1c", tool_response="")
        self.assertEqual(self.read(), {})
        self.expect_denial(self.read())

    def test_concurrent_calls_are_confirmed_individually(self):
        self.submit()
        calls = ["parallel-a", "parallel-b"]
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            self.assertEqual(list(pool.map(lambda c: self.event("PreToolUse", c), calls)), [{}, {}])
            self.assertEqual(list(pool.map(lambda c: self.event("PostToolUse", c, tool_response=""), calls)), [{}, {}])
        self.expect_denial(self.read())

    def test_scope_and_nonfile_inputs(self):
        self.submit()
        other = self.root / "private.ts"
        other.write_text("secret")
        linked = self.script.with_name("Linked.ts")
        linked.symlink_to(other)
        hard = self.script.with_name("Hard.ts")
        os.link(other, hard)
        hidden = self.script.with_name(".private.ts")
        hidden.write_text("hidden")
        huge = self.script.with_name("Huge.ts")
        with huge.open("wb") as stream:
            stream.truncate(guard.MAX_BYTES + 1)
        for filename in (str(other), str(linked), str(hard), str(hidden), str(huge), str(self.root.parent / "other.ts"),
                         "assets/../private.ts", "file:///external/path.ts"):
            with self.subTest(filename=filename):
                self.assertIsNone(guard.source_info(self.root, {"filePath": filename}))
                for _ in range(3):
                    self.assertEqual(self.read({"filePath": filename}), {})
        data = {"filePath": str(self.script), "offset": 0}
        self.assertIsNone(guard.source_info(self.root, data))
        self.assertEqual(self.fire("PreToolUse", tool_name="run_in_terminal", tool_input={"command": "cat assets/Game.ts"}), {})
        self.assertEqual(self.fire("PreToolUse", tool_name="copilot_readFile", tool_input=data), {})

    def test_does_not_open_an_unconfirmed_native_read(self):
        self.submit()
        with patch.object(guard, "byte_signature", side_effect=AssertionError("unexpected file open")):
            self.event("PreToolUse", "new")
            self.event("PostToolUse", "unmatched", tool_response="")
            self.event("PostToolUse", "new", tool_response="error")
            self.event("PreToolUse", "denied-by-host")

    def test_state_redirect_is_never_used(self):
        with tempfile.TemporaryDirectory() as external:
            (self.root / "temp").symlink_to(external, target_is_directory=True)
            self.submit()
            self.assertEqual(list(Path(external).iterdir()), [])
            self.assertEqual(self.read(), {})

    def test_project_guide_and_unknown_paths_or_wire_fields(self):
        self.submit()
        guide = self.root.joinpath(*guard.GUIDE, "references", "gameplay.md")
        guide.parent.mkdir(parents=True)
        guide.write_text("guide")
        self.assertIsNotNone(guard.source_info(self.root, {"filePath": str(guide)}))
        self.assertIsNone(guard.source_info(self.root, {"filePath": str(guide), "extra": True}))
        docs_entry = self.root.joinpath(*guard.DOCS_GUIDE, "GUIDE.md")
        docs_entry.parent.mkdir(parents=True)
        docs_entry.write_text("project guide")
        self.assertIsNotNone(guard.source_info(self.root, {"filePath": str(docs_entry)}))
        self.assertEqual(guard.handle({"hook_event_name": "UserPromptSubmit", "session_id": "s"}, self.root), {})


if __name__ == "__main__":
    unittest.main()
