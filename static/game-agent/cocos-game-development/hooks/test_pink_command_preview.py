import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import pink_command_preview
import pink_delivery_stop as hook


class ProjectPreviewTests(unittest.TestCase):
    def setUp(self):
        work = tempfile.TemporaryDirectory()
        self.addCleanup(work.cleanup)
        self.project = Path(work.name).resolve()
        (self.project / 'assets').mkdir()
        (self.project / 'package.json').write_text('{}')
        self.source = self.project / 'assets/level.ts'
        self.session = 'current'
        self.command = ['project-preview', 'path with spaces']
        self.runner = self.enter_patch()

    def enter_patch(self):
        patcher = patch.object(pink_command_preview, 'run_preview', return_value=('PASS', ''))
        self.addCleanup(patcher.stop)
        return patcher.start()

    def fire(self, event):
        doc = {'session_id': self.session, 'cwd': str(self.project), 'hook_event_name': event}
        return hook.handle(doc, self.project, command=self.command, timeout=5)

    def test_discussion_edit_pass_and_fresh_submission(self):
        self.assertFalse(self.fire('Stop')['continue'])
        self.assertEqual(self.fire('UserPromptSubmit'), {})
        self.assertEqual(self.fire('Stop'), {})
        self.runner.assert_not_called()
        self.fire('UserPromptSubmit')
        self.source.write_text('v1')
        self.assertIn('PASS', self.fire('Stop')['systemMessage'])
        self.assertEqual(self.fire('Stop'), {})
        self.runner.assert_called_once_with(self.project, self.command, 5)
        self.source.write_text('between requests')
        self.fire('UserPromptSubmit')
        self.assertEqual(self.fire('Stop'), {})
        self.assertEqual(self.runner.call_count, 1)

    def test_failure_same_source_preserves_diagnostic_without_rerun(self):
        self.runner.return_value = ('FAIL', 'TypeError at assets/level.ts:8')
        self.fire('UserPromptSubmit')
        self.source.write_text('v1')
        reason = self.fire('Stop')['hookSpecificOutput']['reason']
        self.assertIn('TypeError at assets/level.ts:8', reason)
        self.fire('UserPromptSubmit')  # automatic continuation cannot reset its own repair budget
        stop = self.fire('Stop')
        self.assertFalse(stop['continue'])
        self.assertIn('assets/level.ts:8', stop['stopReason'])
        self.assertEqual(self.runner.call_count, 1)

    def test_changed_source_can_recover_or_end_at_second_failure(self):
        for outcome in ('FAIL', 'PASS'):
            self.session = outcome
            self.fire('UserPromptSubmit')
            self.source.write_text('v1' + outcome)
            self.runner.return_value = ('FAIL', 'first')
            self.assertIn('hookSpecificOutput', self.fire('Stop'))
            self.source.write_text('v2' + outcome)
            self.runner.return_value = (outcome, 'second' if outcome == 'FAIL' else '')
            end = self.fire('Stop')
            if outcome == 'PASS':
                self.assertIn('PASS', end['systemMessage'])
            else:
                self.assertFalse(end['continue'])
                self.assertIn('second', end['stopReason'])
                self.source.write_text('v3')
                self.assertFalse(self.fire('Stop')['continue'])
        self.assertEqual(self.runner.call_count, 4)

    def test_environment_failure_and_edit_during_preview_remain_unverified(self):
        self.fire('UserPromptSubmit')
        self.source.write_text('v1')
        self.runner.return_value = ('UNVERIFIED', 'device disconnected')
        self.assertIn('device disconnected', self.fire('Stop')['stopReason'])
        self.fire('UserPromptSubmit')
        def mutate(*_):
            self.source.write_text('v2')
            return 'PASS', ''
        self.runner.side_effect = mutate
        self.assertIn('源码发生变化', self.fire('Stop')['stopReason'])

    def test_running_claim_survives_nested_stop_and_other_submissions(self):
        self.fire('UserPromptSubmit')
        self.source.write_text('v1')
        def nested(*_):
            self.assertEqual(self.fire('UserPromptSubmit'), {})
            self.assertIn('正在运行', self.fire('Stop')['stopReason'])
            return 'PASS', ''
        self.runner.side_effect = nested
        self.assertIn('PASS', self.fire('Stop')['systemMessage'])
        self.runner.assert_called_once()

    def test_explicit_new_request_supersedes_running_project_stop(self):
        database = self.project/'project-stop.sqlite3'

        def turn(db, event, run=None):
            return pink_command_preview.command_turn(db, event, 'project:A', lambda: 'current', run, 5,
                                                    verify_unedited=True, new_role_request=event=='UserPromptSubmit')

        def submit_during_build():
            with sqlite3.connect(database) as second:
                self.assertEqual(turn(second, 'UserPromptSubmit'), {})
            return 'PASS', ''

        with sqlite3.connect(database) as first:
            turn(first, 'UserPromptSubmit')
            first.commit()
            self.assertIn('已提交新请求', turn(first, 'Stop', submit_during_build)['stopReason'])
            first.commit()
            self.assertIn('PASS', turn(first, 'Stop', lambda: ('PASS', ''))['systemMessage'])

    def test_killed_run_can_recover_after_lease_expires(self):
        self.fire('UserPromptSubmit')
        self.source.write_text('v1')
        with sqlite3.connect(self.project/'temp/cocos-playtest-hooks.sqlite3') as db:
            db.execute("UPDATE command_sessions SET phase='checking',started=1")
        self.assertIn('上次试玩中断', self.fire('Stop')['stopReason'])
        self.fire('UserPromptSubmit')
        self.assertIn('PASS', self.fire('Stop')['systemMessage'])
        self.runner.assert_called_once()


class ReceiptTests(unittest.TestCase):
    def command(self, src, timeout=5):
        with tempfile.TemporaryDirectory() as working:
            return pink_command_preview.run_preview(Path(working), [sys.executable, '-c', src], timeout)

    def test_process_exit_and_receipt_must_agree(self):
        for status, code in pink_command_preview.EXIT.items():
            data = json.dumps({'status': status, 'exit_code': code, 'diagnostic': 'original diagnostic'})
            src = f'import sys; print({data!r}); sys.exit({code})'
            self.assertEqual(self.command(src), (status, '' if status == 'PASS' else 'original diagnostic'))
            if code != 0:
                self.assertEqual(self.command(f'print({data!r})')[0], 'UNVERIFIED')
        for raw in ('{}', '{"status":"PASS","exit_code":false}', '42', '[]', 'success', 'a' * 65537):
            self.assertEqual(self.command(f'print({raw!r})')[0], 'UNVERIFIED')
        self.assertIn('timeout', self.command("import sys; sys.stderr.write('timeout'); sys.exit(34)")[1])
        self.assertIn('1 秒', self.command('import time; time.sleep(5)', timeout=1)[1])

    def test_real_hook_cli_starts_only_after_an_edit(self):
        with tempfile.TemporaryDirectory() as working:
            game = Path(working).resolve()
            (game / 'assets').mkdir()
            (game / 'package.json').write_text('{}')
            (game / 'preview tool.py').write_text(
                "print('{\"status\":\"FAIL\",\"exit_code\":1,\"diagnostic\":\"first runtime error\"}'); raise SystemExit(1)")
            def invoke(event):
                command = [sys.executable, '-B', hook.__file__, '--preview-command', sys.executable, 'preview tool.py']
                request = {'hook_event_name': event, 'session_id': 'test', 'cwd': working}
                raw = subprocess.check_output(command, cwd=game, input=json.dumps(request).encode())
                return json.loads(raw)
            self.assertEqual(invoke('UserPromptSubmit'), {})
            (game/'assets/level.ts').touch()
            self.assertIn('first runtime error', invoke('Stop')['hookSpecificOutput']['reason'])


if __name__ == '__main__':
    unittest.main()
