"""Attach one local engine reference to an observed project playtest. Never start a playtest."""
import hashlib
import json
from pathlib import Path
import os
import re
import shlex
import sqlite3
import subprocess
import sys
import time

from pink_project_preview import CLIENT, PIN, guidance, record

ANSI = re.compile(r'\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))')
TERM_ID = re.compile(r'\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b', re.I)
MAX = 1024 * 1024
APPLICATION_ID = 0x43504642
DATABASE = 'temp/cocos-preview-feedback.sqlite3'
DELIVER = ('当前工程的真实浏览器试玩已通过，交付门禁已接收这份验收。直接用本回执汇报修复和试玩结果，结束本轮。'
           '不再读取 Hook、数据库或重复执行试玩。若需求中仍有未测试的动作，只补验缺少的动作。')


def direct(command, root):
    if not isinstance(command, str) or not command or len(command) > 4000:
        return False
    lex = shlex.shlex(command.replace('\\','/') if os.name == 'nt' else command, posix=True, punctuation_chars=';&|')
    lex.whitespace_split = True
    args = list(lex)
    if len(args) >= 3 and args[0] == 'cd' and args[2] == '&&':
        if (root / args[1]).resolve() != root:
            return False
        args = args[3:]
    # A status-printing suffix is common. It changes the outer shell exit code.
    if ';' in args:
        at = args.index(';')
        tail = args[at+1:]
        if not tail or tail[0] not in ('echo','printf') or any(t in (';', '&', '&&', '|', '||') for t in tail):
            return False
        args = args[:at]
    if len(args) < 2 or not re.fullmatch(r'python(?:3(?:\.\d+)?)?(?:\.exe)?|py(?:\.exe)?', Path(args[0]).name, re.I):
        return False
    scripts = (root / CLIENT, Path(__file__).with_name('pink_project_preview.py').resolve())
    return all(flag in ('-B','-I','-u','-3') for flag in args[1:-1]) and (root / args[-1]).resolve() in scripts


def pinned_client(root):
    pin, client = root / PIN, root / CLIENT
    if pin.resolve() == pin and client.resolve() == client and pin.is_file() and client.is_file():
        expected = pin.read_text(encoding='ascii').strip()
        if hashlib.sha256(client.read_bytes()).hexdigest() == expected:
            return expected
    return None


def state_path(root):
    database = root / DATABASE
    for suffix in ('', '-wal', '-shm', '-journal'):
        path = Path(str(database) + suffix)
        if path.resolve() != path or (path.exists() and (not path.is_file() or path.stat().st_nlink != 1)):
            return None
    return database


def observed_pass(root, session, current, submitted):
    database = state_path(root)
    if not database or not database.is_file():
        return ''
    try:
        with sqlite3.connect(database.as_uri() + '?mode=ro', uri=True, timeout=1) as db:
            if db.execute('PRAGMA application_id').fetchone()[0] != APPLICATION_ID:
                return ''
            client = pinned_client(root)
            row = db.execute('SELECT source FROM passes WHERE session=? AND fingerprint=? AND client=? AND opened>=?',
                             (session, current, client, submitted)).fetchone()
            return row[0][:16] if row else ''
    except (OSError, sqlite3.Error):
        return ''


def parsed_receipts(output):
    decoder = json.JSONDecoder()
    # Ignore shell prompts, logging, ANSI color and exit-code banners surrounding the JSON.
    output = ANSI.sub('', output).replace('\r','\n')
    for match in re.finditer(r'(?m)^[ \t]*\{', output):
        try:
            candidate, _ = decoder.raw_decode(output[match.end()-1:])
        except ValueError:
            continue
        if isinstance(candidate, dict) and candidate.get('status') in ('PASS','FAIL','UNVERIFIED') and 'exit_code' in candidate:
            yield candidate


def durable(root, since):
    # Standard clients may keep receipts when the terminal supplies only a file handle or no text.
    files = []
    ipc = root / '.bench-ipc'
    if ipc.is_dir() and not ipc.is_symlink():
        for request in ipc.glob('*.request'):
            if (not request.is_symlink() and re.fullmatch(r'[0-9a-f]{32}\.request', request.name)
                    and request.stat().st_mtime >= since):
                files.append(request.with_suffix('.response.json'))
                if len(files) > 1:
                    return None  # Concurrent client requests cannot be attributed to this tool call.
    if not files:
        files = [root / 'temp/game-agent-web/latest.json']
    file = files[0]
    if file.is_file() and file.resolve() == file and file.stat().st_mtime >= since and file.stat().st_size <= 65536:
        data = json.loads(file.read_bytes())
        return data.get('result') if file.name == 'latest.json' else data
    return None


def feedback(event, root):
    name = event.get('hook_event_name')
    tool = event.get('tool_name')
    if name not in ('PreToolUse','PostToolUse') or tool not in ('run_in_terminal','get_terminal_output'):
        return {}
    args = event.get('tool_input')
    if not isinstance(args, dict) or (tool == 'run_in_terminal' and not direct(args.get('command'), root)):
        return {}
    if event.get('cwd') and Path(event['cwd']).resolve() != root:
        return {}
    session, call = event.get('session_id'), event.get('tool_use_id')
    if not all(isinstance(s,str) and 0 < len(s) <= 1024 for s in (session,call)):
        return {}
    if tool == 'get_terminal_output' and name != 'PostToolUse':
        return {}
    client = pinned_client(root)
    if not client:
        return {}
    database = state_path(root)
    if not database:
        return {}
    if tool == 'get_terminal_output' and not database.is_file():
        return {}
    database.parent.mkdir(exist_ok=True)
    now = time.time()
    # Never adopt a database left here by another project tool.
    existed = database.exists()
    if existed:
        with database.open('rb') as stream:
            header = stream.read(72)
        if not header.startswith(b'SQLite format 3\0') or int.from_bytes(header[68:72],'big') != APPLICATION_ID:
            return {}
    with sqlite3.connect(database, timeout=1) as db:
        db.execute('BEGIN IMMEDIATE')
        app_id = db.execute('PRAGMA application_id').fetchone()[0]
        if app_id != APPLICATION_ID:
            if existed or app_id or db.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone():
                return {}
            db.execute(f'PRAGMA application_id={APPLICATION_ID}')
        db.execute('CREATE TABLE IF NOT EXISTS calls (session TEXT, call TEXT, opened REAL, terminal TEXT, PRIMARY KEY(session,call))')
        fields = {column[1] for column in db.execute('PRAGMA table_info(calls)')}
        for field in ('fingerprint', 'client'):
            if field not in fields:
                db.execute(f'ALTER TABLE calls ADD COLUMN {field} TEXT')
        db.execute('CREATE TABLE IF NOT EXISTS seen (session TEXT, failure TEXT, seen REAL, PRIMARY KEY(session,failure))')
        db.execute('CREATE TABLE IF NOT EXISTS passes (session TEXT PRIMARY KEY, fingerprint TEXT, '
                   'client TEXT, opened REAL, source TEXT)')
        db.execute('DELETE FROM calls WHERE opened<?',(now-1200,))
        db.execute('DELETE FROM seen WHERE seen<?',(now-86400,))
        db.execute('DELETE FROM passes WHERE opened<?',(now-86400,))
        if name == 'PreToolUse':
            from pink_delivery_stop import gate_result
            fingerprint = gate_result(root, 'fingerprint')
            db.execute('INSERT OR IGNORE INTO calls (session,call,opened,fingerprint,client) VALUES (?,?,?,?,?)',
                       (session, call, now, fingerprint, client))
            return {}
        output = event.get('tool_response')
        if not isinstance(output,str):
            return {}
        if tool == 'run_in_terminal':
            started = db.execute('SELECT opened,call,fingerprint,client FROM calls WHERE session=? AND call=?',(session,call)).fetchone()
        else:
            terminal = args.get('id')
            if not isinstance(terminal,str) or not TERM_ID.fullmatch(terminal):
                return {}
            started = db.execute('SELECT opened,call,fingerprint,client FROM calls WHERE session=? AND terminal=? ORDER BY opened DESC LIMIT 1',
                                 (session,terminal)).fetchone()
            if not started:
                return {}
        receipts = list(parsed_receipts(output))
        if len(receipts) > 1:
            return {}
        receipt = receipts[0] if receipts else (durable(root,started[0]) if started else None)
        if not isinstance(receipt,dict):
            if started and tool == 'run_in_terminal':
                ids = TERM_ID.findall(output)
                if len(set(ids)) == 1:
                    db.execute('UPDATE calls SET terminal=? WHERE session=? AND call=?',(ids[0],session,call))
            return {}
        if started:
            db.execute('DELETE FROM calls WHERE session=? AND call=?',(session,started[1]))
        diagnostic, source = receipt.get('diagnostic'), receipt.get('source')
        if (receipt.get('status') == 'PASS' and type(receipt.get('exit_code')) is int
                and receipt['exit_code'] == 0 and receipt.get('stage') == 'browser'
                and isinstance(source, str) and re.fullmatch('[a-f0-9]{64}', source)
                and started and started[2] and started[3] == client):
            from pink_delivery_stop import gate_result
            if gate_result(root, 'fingerprint') == started[2]:
                db.execute('INSERT INTO passes VALUES (?,?,?,?,?) ON CONFLICT(session) DO UPDATE SET '
                           'fingerprint=excluded.fingerprint,client=excluded.client,opened=excluded.opened,source=excluded.source '
                           'WHERE excluded.opened>=passes.opened', (session, started[2], client, started[0], source))
                return {'hookSpecificOutput': {'hookEventName': 'PostToolUse', 'additionalContext': DELIVER}}
        if started and receipt.get('status') == 'FAIL':
            db.execute('DELETE FROM passes WHERE session=? AND fingerprint=? AND opened<=?',
                       (session, started[2], started[0]))
        if (receipt.get('status') != 'FAIL' or type(receipt.get('exit_code')) is not int or receipt['exit_code'] != 1
                or not isinstance(diagnostic,str) or not diagnostic.strip() or receipt.get('knowledge')
                or not isinstance(source,str) or not re.fullmatch('[a-f0-9]{64}',source)):
            return {}
        hint = guidance(root, diagnostic)
        if not hint:
            return {}
        guide, step = hint.get('knowledge', ''), hint.get('next_step', '')
        first = diagnostic.strip().splitlines()[0]
        key = hashlib.sha256((source+'\0'+first+'\0'+guide+'\0'+step).encode()).hexdigest()
        if db.execute('INSERT OR IGNORE INTO seen VALUES (?,?,?)',(session,key,now)).rowcount != 1:
            return {}
        db.execute('DELETE FROM seen WHERE rowid IN (SELECT rowid FROM seen ORDER BY seen DESC LIMIT -1 OFFSET 256)')
    try:
        record(root, 'terminal', {**receipt, **hint})
    except (OSError, sqlite3.Error):
        pass
    if guide:
        step += (' 参考 ' if step else '首错参考 ') + guide + '。'
    return {'hookSpecificOutput':{'hookEventName':'PostToolUse',
            'additionalContext':step}}


if __name__ == '__main__':
    data = sys.stdin.buffer.read(MAX+1)
    try:
        result = feedback(json.loads(data),Path.cwd().resolve()) if len(data)<=MAX else {}
    except (OSError,ValueError,TypeError,AttributeError,sqlite3.Error,RecursionError,subprocess.TimeoutExpired):
        result = {}
    print(json.dumps(result,ensure_ascii=False))
