"""Optional PinK 0.0.2.2 hook for source changes and project playtest evidence."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import subprocess
import sys


GATE = Path(__file__).resolve().parents[1] / "scripts" / "playtest_gate.py"
MAX_INPUT = 1024 * 1024
VERIFY = "游戏源码已改变，尚缺当前版本的试玩验收。请运行真实游戏，验证本次玩家操作与画面，保存报告，直到 playtest_gate.py status 返回 PASS。"
UNVERIFIED = "试玩仍未验收，本轮已中止。请查看运行问题或证据报告，再继续此任务。"
UNAVAILABLE = "试玩门禁未能核对工程。请检查工程根目录、临时目录和同包的 playtest_gate.py 后重试。"


def fail(event, message):
    if event == "UserPromptSubmit":
        return {"decision": "block", "reason": message}
    return {"continue": False, "stopReason": message}


def gate_result(project, action):
    result = subprocess.run(
        [sys.executable, "-X", "utf8", str(GATE), "--project", str(project), action],
        cwd=project, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, timeout=30, check=False,
    )
    line = result.stdout.decode("utf-8").strip()
    if action == "fingerprint" and result.returncode == 0 and re.fullmatch(r"[a-f0-9]{64}", line):
        return line
    if action == "status":
        if result.returncode == 0 and line.startswith("PASS "):
            return True
        if result.returncode == 1:
            return False
    raise ValueError("unexpected verifier response")


def handle(document, project, verify=gate_result, command=None, timeout=480, project_preview=False):
    if not isinstance(document, dict):
        return {}
    event = document.get("hook_event_name")
    if event not in ("UserPromptSubmit", "Stop"):
        return {}
    session = document.get("session_id")
    try:
        project = project.resolve(strict=True)
        if not (project / "package.json").is_file() or not (project / "assets").is_dir():
            return {}
        if document.get("cwd") and Path(document["cwd"]).resolve(strict=True) != project:
            raise ValueError("workspace mismatch")
        if not isinstance(session, str) or not session or len(session) > 1024:
            raise ValueError("missing session")
        key = hashlib.sha256(session.encode("utf-8")).hexdigest()
        temporary = project / "temp"
        database = temporary / "cocos-playtest-hooks.sqlite3"
        sidecars = [Path(str(database) + suffix) for suffix in ("-journal", "-wal", "-shm")]
        if any(path.is_symlink() for path in (temporary, database, *sidecars)):
            raise ValueError("linked state")
        if any(path.exists() and (not path.is_file() or path.stat().st_nlink > 1)
               for path in (database, *sidecars)):
            raise ValueError("foreign state")
        temporary.mkdir(exist_ok=True)
        db = sqlite3.connect(database, timeout=4)
        try:
            with db:
                if project_preview:
                    import pink_command_preview
                    from pink_project_preview import play
                    from pink_preview_feedback import observed_pass
                    prompt = document.get('prompt')
                    gameplay_request = (isinstance(prompt, str) and
                        re.search(r'(?:制作|开发|做|创建|修复?|完成|修改|实现|交付|验收|试玩|玩通).{0,30}(?:游戏|玩法|关卡|可玩|可交付|试玩|玩通)|'
                                  r'(?:游戏|玩法|关卡).{0,30}(?:修|交付|验收|试玩|玩通)|'
                                  r'\b(?:make|create|build|fix|finish|test|playtest)\b.{0,50}\b(?:game|level|playable)\b',
                                  prompt, re.I) is not None)
                    role_receipts = getattr(pink_command_preview, 'ROLE_RECEIPTS', False)
                    role_options = {'new_role_request': isinstance(prompt, str) and bool(prompt.strip())} if role_receipts else {}

                    def run():
                        receipt = play(project, timeout, trigger='stop')
                        return receipt if role_receipts else pink_command_preview.verdict(receipt)

                    result = pink_command_preview.command_turn(
                        db, event, 'project:' + key, lambda: verify(project, 'fingerprint'), run, timeout,
                        repair_limit=3, verify_unedited=gameplay_request,
                        observed_pass=lambda current, submitted: observed_pass(project, session, current, submitted), **role_options)
                    if event == 'UserPromptSubmit' and not result and gameplay_request:
                        runner = Path(__file__).with_name('pink_project_preview.py').resolve()
                        if project in runner.parents:
                            runner = runner.relative_to(project)
                        return {'hookSpecificOutput': {'hookEventName': event, 'additionalContext':
                            f'在工程根用 python3 {runner.as_posix()} 试玩。维修先取当前回执，新玩法可操作时跑。'
                            'FAIL 优先按诊断小改并复验。收到当前版本的 browser PASS 后，直接汇报已验动作并交付。'}}
                    return result
                if command:
                    from pink_command_preview import command_turn, run_preview
                    scope = hashlib.sha256(json.dumps([key, command, timeout]).encode()).hexdigest()
                    return command_turn(db, event, scope, lambda: verify(project, 'fingerprint'),
                                        lambda: run_preview(project, command, timeout), timeout)
                db.execute("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, baseline TEXT NOT NULL, phase TEXT NOT NULL)")
                record = db.execute("SELECT baseline, phase FROM sessions WHERE id = ?", (key,)).fetchone()
                if event == "UserPromptSubmit":
                    if record is None:
                        db.execute("INSERT OR IGNORE INTO sessions VALUES (?, ?, 'pending')", (key, verify(project, "fingerprint")))
                    elif record[1] == "checked":
                        db.execute("UPDATE sessions SET baseline = ?, phase = 'pending' WHERE id = ?",
                                   (verify(project, "fingerprint"), key))
                    else:
                        db.execute("UPDATE sessions SET phase = 'pending' WHERE id = ?", (key,))
                    return {}
                if record is None:
                    return fail(event, "此请求未记录开工版本。请确认 UserPromptSubmit 和 Stop 两项均已启用，再发送新请求。")
                current = verify(project, "fingerprint")
                if current == record[0] or verify(project, "status"):
                    db.execute("UPDATE sessions SET baseline = ?, phase = 'checked' WHERE id = ?", (current, key))
                    return {}
                if record[1] == "retry":
                    return fail(event, UNVERIFIED)
                db.execute("UPDATE sessions SET phase = 'retry' WHERE id = ?", (key,))
                return {"hookSpecificOutput": {"hookEventName": "Stop", "decision": "block", "reason": VERIFY}}
        finally:
            db.close()
    except (OSError, sqlite3.Error, ValueError, TypeError, RuntimeError, subprocess.TimeoutExpired):
        return fail(event, UNAVAILABLE)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--preview-timeout', type=int, default=480)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--preview-command', nargs=argparse.REMAINDER)
    modes.add_argument('--project-preview', action='store_true')
    args = parser.parse_args()
    if args.preview_timeout <= 0 or args.preview_command == []:
        print(json.dumps({'continue': False, 'stopReason': '请检查试玩命令及超时配置。'}))
        return
    raw = sys.stdin.buffer.read(MAX_INPUT + 1)
    try:
        if len(raw) > MAX_INPUT:
            raise ValueError("large event")
        document = json.loads(raw)
    except (ValueError, RecursionError):
        # Both registered events in this opt-in workspace must retain a visible failure.
        print(json.dumps({"continue": False, "stopReason": "试玩门禁不能读取本轮 Hook 输入。"}))
        return
    print(json.dumps(handle(document, Path.cwd(), command=args.preview_command, timeout=args.preview_timeout,
                            project_preview=args.project_preview)))


if __name__ == "__main__":
    main()
