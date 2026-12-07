import base64
import contextlib
import io
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

import playtest_gate as gate


PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQ"
    "L9wDAAHnAUXs+sHvAAAAAElFTkSuQmCC"
)


class PlaytestGateTest(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.root = Path(work.name).resolve()
        self.game = self.root / "Game With Spaces"
        (self.game / "assets").mkdir(parents=True)
        (self.game / "package.json").write_text('{"name":"test-game"}', encoding="utf-8")
        self.player = self.game / "assets" / "player.ts"
        self.player.write_text("export const speed = 4;", encoding="utf-8")
        self.config = self.root / "config.json"
        self.config.write_text('{"url":"http://127.0.0.1:8123"}', encoding="utf-8")
        self.store = self.game / ".cocos-agent" / "playtests"
        self.receipt = self.store / "latest.json"

    def make_report(self, folder):
        actions = ["visual", "move", "jump", "fire"]
        report = {
            "schemaVersion": 1, "status": "PASS", "url": "http://127.0.0.1:8123/",
            "errors": [], "checks": [{"id": action, "status": "PASS"} for action in actions],
            "inputs": [{"action": action, "type": "down", "key": key, "atMs": index * 100}
                       for index, (action, key) in enumerate(zip(actions[1:], ["KeyD", "Space", "KeyJ"]))],
            "artifacts": {name: name + ".png" for name in ("ready", "move", "jump", "fire")},
        }
        for image in report["artifacts"].values():
            (folder / image).write_bytes(PNG)
        (folder / "report.json").write_text(json.dumps(report), encoding="utf-8")
        return report

    def invoke(self, operation, project=None):
        argv = ["playtest_gate.py", "--project", str(project or self.game), operation]
        if operation == "run":
            argv += ["--config", str(self.config)]
        output = io.StringIO()
        with mock.patch.object(sys, "argv", argv), contextlib.redirect_stdout(output):
            code = gate.main()
        return code, output.getvalue().strip()

    def run_with(self, produce, code=0):
        def fake_browser(args, cwd):
            self.assertEqual(self.game, cwd)
            self.assertEqual(str(self.config), args[args.index("--config") + 1])
            run = Path(args[args.index("--out") + 1])
            self.assertEqual(self.store, run.parent)
            produce(run)
            return subprocess.CompletedProcess(args, code)
        with mock.patch.object(gate.subprocess, "run", side_effect=fake_browser):
            return self.invoke("run")

    def publish(self):
        code, result = self.run_with(self.make_report)
        self.assertEqual(0, code)
        self.assertTrue(result.startswith("PASS "))
        self.assertEqual(0, self.invoke("status")[0])
        return self.store / json.loads(self.receipt.read_text())["run"]

    def test_incomplete_or_failed_evidence(self):
        folder = self.root / "report"
        folder.mkdir()
        for case in ("missing check", "duplicate check", "failed check", "errors", "no inputs", "duplicate screenshot",
                     "missing screenshot", "not a PNG", "path traversal"):
            with self.subTest(case=case):
                result = self.make_report(folder)
                if case == "missing check":
                    result["checks"].pop()
                elif case == "duplicate check":
                    result["checks"][-1] = result["checks"][0]
                elif case == "failed check":
                    result["checks"][-1]["status"] = "FAIL"
                elif case == "errors":
                    result["errors"] = [{"message": "player failed to load"}]
                elif case == "no inputs":
                    result["inputs"] = []
                elif case == "duplicate screenshot":
                    result["artifacts"]["fire"] = "jump.png"
                elif case == "missing screenshot":
                    (folder / "fire.png").unlink()
                elif case == "not a PNG":
                    (folder / "fire.png").write_bytes(b"not an image")
                elif case == "path traversal":
                    result["artifacts"]["fire"] = "../outside.png"
                path = folder / "report.json"
                path.write_text(json.dumps(result), encoding="utf-8")
                with self.assertRaises((ValueError, OSError)):
                    gate.evidence(path)

    def test_changed_source_screenshot_or_report_invalidates_pass(self):
        run = self.publish()
        for file in (self.player, run / "fire.png", run / "report.json"):
            with self.subTest(file=file.name):
                original = file.read_bytes()
                file.write_bytes(original + b"\n")
                self.assertEqual(1, self.invoke("status")[0])
                file.write_bytes(original)
                self.assertEqual(0, self.invoke("status")[0])

    def test_failed_or_racing_run_preserves_previous_receipt(self):
        self.publish()
        previous = self.receipt.read_bytes()
        self.player.write_text("export const speed = 7;", encoding="utf-8")
        self.assertEqual(1, self.run_with(self.make_report, code=1)[0])
        self.assertEqual(previous, self.receipt.read_bytes())
        self.assertEqual(1, self.invoke("status")[0])

        def racing_browser(folder):
            self.make_report(folder)
            self.player.write_text("export const speed = 8;", encoding="utf-8")
        with self.assertRaises(ValueError):
            self.run_with(racing_browser)
        self.assertEqual(previous, self.receipt.read_bytes())
        names = {path.name for path in self.store.iterdir()}
        with mock.patch.object(Path, "replace", side_effect=OSError("could not publish")):
            with self.assertRaises(OSError):
                gate.write_receipt(self.store, self.receipt, {"new": True})
        self.assertEqual(names, {path.name for path in self.store.iterdir()})
        self.assertEqual(previous, self.receipt.read_bytes())

    def test_relocated_game_uses_its_own_sources_and_evidence(self):
        self.publish()
        other = self.root / "copy"
        shutil.copytree(self.game, other)
        self.assertNotIn(str(self.game), self.receipt.read_text())
        self.assertEqual(0, self.invoke("status", other)[0])
        (other / "assets" / "player.ts").write_text("different game", encoding="utf-8")
        self.assertEqual(1, self.invoke("status", other)[0])
        self.assertEqual(0, self.invoke("status")[0])
        stored = json.loads(self.receipt.read_text())
        for escaped in ("../run-outside", "run-../elsewhere", str(self.root / "run-outside")):
            with self.subTest(escaped=escaped):
                self.receipt.write_text(json.dumps({**stored, "run": escaped}), encoding="utf-8")
                self.assertEqual(1, self.invoke("status")[0])

    def test_linked_source_content_changes_invalidate_pass(self):
        targets = self.root / "shared"
        targets.mkdir()
        texture = targets / "texture.txt"
        texture.write_text("red", encoding="utf-8")
        mesh_folder = targets / "models"
        mesh_folder.mkdir()
        mesh = mesh_folder / "mesh.txt"
        mesh.write_text("box", encoding="utf-8")
        (self.game / "assets" / "texture.txt").symlink_to(texture)
        (self.game / "assets" / "models").symlink_to(mesh_folder, target_is_directory=True)
        self.publish()
        for target in (texture, mesh):
            with self.subTest(target=target.name):
                old = target.read_bytes()
                target.write_bytes(old + b" changed")
                self.assertEqual(1, self.invoke("status")[0])
                target.write_bytes(old)
                self.assertEqual(0, self.invoke("status")[0])

    def test_source_directory_link_to_ancestor_terminates_and_keeps_real_files(self):
        assets = self.game / "assets"
        folder = assets / "level"
        folder.mkdir()
        (folder / "parent").symlink_to(assets, target_is_directory=True)
        command = [sys.executable, gate.__file__, "--project", str(self.game), "fingerprint"]

        def fingerprint():
            return subprocess.run(command, capture_output=True, check=True, timeout=5).stdout.strip()

        initial = fingerprint()
        self.assertRegex(initial, b"^[0-9a-f]{64}$")
        self.assertEqual(initial, fingerprint())
        self.player.write_text("export const speed = 5;", encoding="utf-8")
        self.assertNotEqual(initial, fingerprint())

    def test_linked_report_or_screenshot_cannot_publish_or_validate(self):
        first = self.publish()
        previous = self.receipt.read_bytes()
        for filename in ("report.json", "fire.png"):
            with self.subTest(filename=filename):
                def link_previous(folder):
                    self.make_report(folder)
                    (folder / filename).unlink()
                    (folder / filename).symlink_to(first / filename)
                with self.assertRaises(ValueError):
                    self.run_with(link_previous)
                self.assertEqual(previous, self.receipt.read_bytes())
        report = first / "report.json"
        elsewhere = self.root / "report.json"
        report.rename(elsewhere)
        report.symlink_to(elsewhere)
        self.assertEqual(1, self.invoke("status")[0])


if __name__ == "__main__":
    unittest.main()
