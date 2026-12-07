"""Remote watch regressions using throwaway local bare Git remotes only."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import engine_upstream as upstream


class RemoteWatchTest(unittest.TestCase):
    def setUp(self):
        env = patch.dict(os.environ, {"GIT_ALLOW_PROTOCOL": "file", "GIT_CONFIG_GLOBAL": os.devnull,
                                      "GIT_CONFIG_NOSYSTEM": "1"})
        env.start()
        self.addCleanup(env.stop)
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.bare, self.pub, self.work = (root / name for name in ("remote.git", "publisher", "working copy"))
        self.git(root, "init", "--bare", "-b", "main", str(self.bare))
        self.git(root, "init", "-b", "main", str(self.pub))
        self.commit(self.pub, "initial")
        self.git(self.pub, "remote", "add", "origin", str(self.bare))
        self.git(self.pub, "push", "--set-upstream", "origin", "main")
        self.git(root, "clone", str(self.bare), str(self.work))
        self.sources = {"engine": {"root": str(self.work)}}
        self.settings = {"engine": {"interval": 60}}

    @staticmethod
    def git(root, *args, check=True):
        return subprocess.run(["git", "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                               "-C", str(root), *args], check=check, capture_output=True, text=True)

    def commit(self, root, value):
        (root / "value").write_text(value)
        self.git(root, "add", "value")
        self.git(root, "commit", "-m", value)
        return self.git(root, "rev-parse", "HEAD").stdout.strip()

    def inspect(self, previous=None, now=0):
        return upstream.inspect_upstream(self.sources, self.settings, previous or {}, now)

    def test_watch_is_explicit_and_limited_to_engine_or_cli(self):
        with patch.object(upstream, "git", side_effect=AssertionError("unexpected Git invocation")):
            self.assertEqual(upstream.inspect_upstream(self.sources, {}, {}, 0), ({}, []))
            self.assertEqual(upstream.inspect_upstream(self.sources, {"game": {"interval": 1}}, {}, 0), ({}, []))

    def test_remote_only_change_cache_and_local_catchup(self):
        old = self.git(self.work, "show-ref").stdout
        cache, notices = self.inspect()
        self.assertEqual(notices, [])
        tip = self.commit(self.pub, "published")
        self.git(self.pub, "push")
        with patch.object(upstream, "query", side_effect=AssertionError("unexpected network check")):
            self.assertEqual(self.inspect(cache, 59), (cache, []))
        new, notices = self.inspect(cache, 60)
        self.assertEqual(notices, [{"source": "engine", "status": "REMOTE", "id": tip}])
        self.assertEqual(old, self.git(self.work, "show-ref").stdout)
        self.assertNotEqual(self.git(self.work, "cat-file", "-e", tip, check=False).returncode, 0)
        self.assertEqual(self.git(self.work, "status", "--porcelain").stdout, "")
        with patch.object(upstream, "query", side_effect=AssertionError("unexpected network check")):
            self.assertEqual(self.inspect(new, 61)[1], notices)
            self.git(self.work, "pull", "--ff-only")
            self.assertEqual(self.inspect(new, 62)[1], [])

    def test_known_local_ahead_and_divergence(self):
        self.commit(self.work, "local ahead")
        self.assertEqual(self.inspect()[1], [])
        tip = self.commit(self.pub, "remote diverged")
        self.git(self.pub, "push")
        self.git(self.work, "fetch", "origin")
        self.assertEqual(self.inspect()[1], [{"source": "engine", "status": "REMOTE", "id": tip}])

    def test_branch_switch_remote_url_change_and_unavailable_retry(self):
        cache, _ = self.inspect()
        self.git(self.work, "checkout", "-b", "other", "--track", "origin/main")
        with patch.object(upstream, "query", wraps=upstream.query) as query:
            cache, notices = self.inspect(cache, 1)
            self.assertEqual(notices, [])
            self.assertEqual(query.call_count, 1)
        fake = self.bare.parent / "secret-marker-do-not-log.git"
        self.git(self.work, "remote", "set-url", "origin", str(fake))
        failed, notices = self.inspect(cache, 2)
        self.assertEqual(notices[0]["status"], "UNAVAILABLE")
        self.assertNotIn("secret-marker", json.dumps([failed, notices]))
        with patch.object(upstream, "query", side_effect=AssertionError("error cache ignored")):
            self.assertEqual(self.inspect(failed, 3), (failed, notices))
        self.git(self.work, "remote", "set-url", "origin", str(self.bare))
        self.assertEqual(self.inspect(failed, 4)[1], [])

    def test_detached_untracked_or_parent_repository_is_never_queried(self):
        with patch.object(upstream, "query", side_effect=AssertionError("no remote should be queried")):
            self.git(self.work, "checkout", "--detach")
            self.assertIn("没有检出", self.inspect()[1][0]["reason"])
            self.git(self.work, "checkout", "-b", "personal")
            self.assertIn("没有跟踪", self.inspect()[1][0]["reason"])
            inside = self.work / "nested"
            inside.mkdir()
            self.sources["engine"]["root"] = str(inside)
            self.assertIn("没有独立", self.inspect()[1][0]["reason"])

    def test_remote_branch_missing_and_invalid_cache(self):
        cache, _ = self.inspect()
        cache["engine"]["id"] = "--invalid"
        with patch.object(upstream, "query", wraps=upstream.query) as query:
            self.assertEqual(self.inspect(cache, 1)[1], [])
            self.assertEqual(query.call_count, 1)
        self.git(self.bare, "update-ref", "-d", "refs/heads/main")
        self.assertIn("没有公布", self.inspect()[1][0]["reason"])

    def test_failed_or_timed_out_query_never_exposes_git_output(self):
        with patch.object(upstream.subprocess, "run", side_effect=subprocess.TimeoutExpired("private-url", 8)):
            self.assertEqual(upstream.query(self.work, "origin", "refs/heads/main"), {"error": "unavailable"})

    def test_project_cli_can_defer_remote_tip_independently_of_local_state(self):
        project = self.bare.parent / "game"
        project.mkdir()
        (self.work / "package.json").write_text('{"version":"4.0.0"}')
        (self.work / "cc.config.json").write_text("{}")
        command = [sys.executable, "-B", str(Path(__file__).with_name("engine_update.py")),
                   "--project", str(project), "--engine", str(self.work)]
        def cli(*args):
            return subprocess.run(command + list(args), capture_output=True, text=True, check=True).stdout
        self.assertIn("WATCH engine", cli("watch", "--source", "engine", "--minutes", "60"))
        tip = self.commit(self.pub, "remote update")
        self.git(self.pub, "push")
        first = cli("check")
        self.assertIn("REMOTE engine " + tip, first)
        cli("defer-remote", "--source", "engine", tip)
        deferred = cli("check")
        self.assertEqual(deferred.splitlines()[0], first.splitlines()[0])
        self.assertNotIn("REMOTE engine", deferred)
        cli("unwatch", "--source", "engine")
        self.assertNotIn("REMOTE engine", cli("check"))


if __name__ == "__main__":
    unittest.main()
