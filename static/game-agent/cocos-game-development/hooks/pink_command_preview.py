"""Run a maintainer-selected playtest and continue once on a gameplay failure."""
import json
import re
import subprocess
import tempfile
import time


EXIT = {'PASS': 0, 'FAIL': 1, 'UNVERIFIED': 2}
ROLE_RECEIPTS = True


def compact(value):
    return re.sub(r'[\x00-\x09\x0b-\x1f\x7f]', '', value).strip()[:1000]


def execute_receipt(project, argv, timeout):
    with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as errors:
        try:
            process = subprocess.run(argv, cwd=project, stdin=subprocess.DEVNULL, stdout=output,
                                     stderr=errors, timeout=timeout, shell=False)
        except subprocess.TimeoutExpired:
            return {'status': 'UNVERIFIED', 'exit_code': 2, 'diagnostic': f'试玩命令超过 {timeout} 秒。'}
        except OSError as error:
            return {'status': 'UNVERIFIED', 'exit_code': 2, 'diagnostic': compact(str(error))}
        try:
            output.seek(0)
            raw = output.read(65537)
            if len(raw) > 65536:
                raise ValueError('oversized receipt')
            receipt = json.loads(raw)
            status, diagnostic = receipt['status'], receipt.get('diagnostic', '')
            if (not isinstance(diagnostic, str) or EXIT[status] != process.returncode
                    or type(receipt.get('exit_code')) is not int or receipt['exit_code'] != process.returncode
                    or (status != 'PASS' and not diagnostic.strip())):
                raise ValueError('invalid receipt')
            return receipt
        except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
            errors.seek(0)
            detail = compact(errors.read(1500).decode('utf-8', 'replace'))
            return {'status': 'UNVERIFIED', 'exit_code': 2, 'diagnostic': f'试玩命令退出 {process.returncode}，缺少一致的 JSON 回执。{detail}'}


def verdict(receipt):
    if receipt['status'] == 'PASS':
        source = receipt.get('source')
        return 'PASS', source[:16] if isinstance(source, str) and re.fullmatch('[a-f0-9]{64}', source) else ''
    detail = compact(receipt['diagnostic'])
    if isinstance(receipt.get('next_step'), str) and receipt['next_step']:
        detail += '\n' + compact(receipt['next_step'])
    if isinstance(receipt.get('knowledge'), str) and receipt['knowledge']:
        detail += '\n首错参考 ' + compact(receipt['knowledge']) + '。'
    return receipt['status'], detail


def run_preview(project, argv, timeout):
    return verdict(execute_receipt(project, argv, timeout))


def stopped(reason):
    return {'continue': False, 'stopReason': reason}


def command_turn(db, event, key, fingerprint, run, timeout, *, repair_limit=1, verify_unedited=False,
                 observed_pass=None, new_role_request=False, receipt_uses_fingerprint=False):
    # Each invocation uses a separate connection. Claim the run before starting
    # the potentially long build, leaving other sessions free to use the database.
    db.execute('CREATE TABLE IF NOT EXISTS command_sessions (id TEXT PRIMARY KEY, baseline TEXT, '
               'phase TEXT, source TEXT, diagnostic TEXT, started REAL, repairs INTEGER NOT NULL DEFAULT 0, '
               'submitted REAL NOT NULL DEFAULT 0)')
    current = fingerprint()
    now = time.time()
    db.execute('BEGIN IMMEDIATE')
    columns = {col[1] for col in db.execute('PRAGMA table_info(command_sessions)')}
    for column, definition in (
            ('repairs', 'INTEGER NOT NULL DEFAULT 0'), ('submitted', 'REAL NOT NULL DEFAULT 0'),
            ('role_observation', "TEXT NOT NULL DEFAULT ''"), ('role_offered', 'INTEGER NOT NULL DEFAULT 0')):
        if column not in columns:
            db.execute(f'ALTER TABLE command_sessions ADD COLUMN {column} {definition}')
    row = db.execute('SELECT baseline, phase, source, diagnostic, started, repairs, submitted, '
                     'role_observation, role_offered FROM command_sessions WHERE id=?',
                     (key,)).fetchone()
    if row and row[1] in ('checking', 'rechecking'):
        if now - row[4] <= timeout + 60:
            if event == 'UserPromptSubmit' and new_role_request:
                db.execute("UPDATE command_sessions SET baseline=?,submitted=?,role_observation='',role_offered=0 WHERE id=?",
                           ('' if verify_unedited else current, now, key))
            return {} if event == 'UserPromptSubmit' else stopped('当前会话的试玩正在运行，等待该次回执。')
        db.execute("UPDATE command_sessions SET phase='halted',diagnostic=? WHERE id=?",
                   ('上次试玩中断，请从新请求恢复。', key))
        row = (row[0], 'halted', row[2], '上次试玩中断，请从新请求恢复。', *row[4:])
    if event == 'UserPromptSubmit':
        if not row or row[1] == 'checked':
            db.execute('INSERT OR REPLACE INTO command_sessions (id,baseline,phase,source,diagnostic,started,submitted) '
                       "VALUES (?,?,'pending','','',0,?)",
                       (key, '' if verify_unedited else current, now))
        elif row[1] == 'halted':
            db.execute("UPDATE command_sessions SET phase='pending',repairs=0,submitted=? WHERE id=?", (now, key))
        else:
            db.execute("UPDATE command_sessions SET submitted=? WHERE id=?", (now, key))
        if new_role_request:
            db.execute("UPDATE command_sessions SET role_observation='',role_offered=0 WHERE id=?", (key,))
        return {}
    if not row:
        return stopped('尚无修改前的游戏指纹。请对 UserPromptSubmit 和 Stop 配置同一试玩命令，再发送请求。')
    baseline, phase, source, diagnostic, _, repairs, submitted, previous_failure, offered = row
    if current == baseline:
        db.execute("UPDATE command_sessions SET phase='checked', diagnostic='' WHERE id=?", (key,))
        return {}
    passed = observed_pass(current, submitted) if observed_pass and submitted else ''
    if passed:
        db.execute("UPDATE command_sessions SET baseline=?,phase='checked',diagnostic='' WHERE id=?", (current, key))
        return {'systemMessage': f'项目试玩 PASS。回执源码 {passed}。'}
    if phase == 'halted' or (phase == 'retry' and source == current):
        db.execute("UPDATE command_sessions SET phase='halted' WHERE id=?", (key,))
        return stopped('当前版本仍未通过试玩。' + diagnostic)
    checking = 'rechecking' if phase == 'retry' else 'checking'
    db.execute("UPDATE command_sessions SET phase=?,source=?,started=? WHERE id=?", (checking, current, now, key))
    db.commit()
    result = run()
    receipt = result if isinstance(result, dict) else None
    status, diagnostic = verdict(receipt) if receipt is not None else result
    source_matches = not receipt_uses_fingerprint or (receipt is not None and receipt.get('source') == current)
    if current != fingerprint():
        status, diagnostic = 'UNVERIFIED', '试玩期间游戏源码发生变化，请验证最新版本。'
    elif status == 'PASS' and not source_matches:
        status, diagnostic = 'UNVERIFIED', '浏览器实际使用的源码与当前游戏不同。'
    # A new user prompt may arrive while the old build holds the run slot.
    superseded = db.execute("UPDATE command_sessions SET phase='pending',source='',diagnostic='',started=0,repairs=0 "
                            'WHERE id=? AND started=? AND submitted<>?', (key, now, submitted)).rowcount
    if superseded:
        return stopped('试玩期间已提交新请求，请验证新请求。')
    if status == 'PASS':
        db.execute("UPDATE command_sessions SET baseline=?,phase='checked',diagnostic='' WHERE id=? AND started=?",
                   (current, key, now))
        return {'systemMessage': '项目试玩 PASS。' + (f'回执源码 {diagnostic}。' if diagnostic else '')}
    retry = status == 'FAIL' and repairs < repair_limit
    observation = role_hint = ''
    if retry and source_matches and not offered and receipt is not None:
        from project_role import failure_observation
        failure = failure_observation(receipt)
        if failure:
            specialist, signature, failed_source = failure
            previous_signature, _, previous_source = previous_failure.partition(':')
            observation = signature + ':' + failed_source
            if previous_signature == signature and previous_source != failed_source:
                role_hint = (f'角色介入：不同源码的实际试玩在同一 SDK、同一方案下再次出现该故障。'
                             f'需要时只请 {specialist} 提出一项修复建议，再由主会话修改和复验。'
                             '若本轮已请过角色或宿主不支持，沿首错参考继续。详见 references/role-intervention.md。')
    db.execute('UPDATE command_sessions SET phase=?,diagnostic=?,repairs=?,role_observation=?,role_offered=? '
               'WHERE id=? AND started=?',
               ('retry' if retry else 'halted', diagnostic, repairs + int(retry), observation,
                int(offered or bool(role_hint)), key, now))
    reason = f'试玩 {status}\n{diagnostic}'
    if role_hint:
        reason += '\n' + role_hint
    if retry:
        return {'hookSpecificOutput': {'hookEventName': 'Stop', 'decision': 'block',
                                       'reason': reason + '\n修复后结束本轮，Hook 会对新版本再试玩一次。'}}
    return stopped(reason)
