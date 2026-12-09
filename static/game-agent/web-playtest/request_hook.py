"""Bind a PinK turn to the exact Web playtest plan verified by the project client."""
import argparse
from datetime import datetime
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import sys
import uuid

ROOT = Path.cwd().resolve()
PLAN = ROOT / 'settings/game-agent-playtest.json'
HOOKS = ROOT / 'docs/game-agent/cocos-game-development/hooks'
sys.path.insert(0, str(HOOKS))
import pink_command_preview
from web_source import open_state, source_fingerprint
from pink_project_preview import play

GAME = re.compile(r'(?:制作|开发|做|创建|修复?|完成|修改|实现|交付|验收|试玩|玩通).{0,35}(?:游戏|玩法|关卡|跳跃|射击|碰撞|可玩)|'
                  r'(?:游戏|玩法|关卡).{0,30}(?:修复|交付|验收|试玩|玩通)|'
                  r'\b(?:make|create|build|fix|finish|test|playtest)\b.{0,50}\b(?:game|gameplay|level|playable)\b', re.I)
ENTRY = '.cocos-agent/web-request.py'
BIND = f'python3 -B {ENTRY} bind'
TRANSCRIPT_TAIL = 256 * 1024


def state():
    folder = ROOT / 'temp/game-agent-web'
    if folder.resolve() != folder:
        raise ValueError('试玩状态目录不能使用符号链接')
    folder.mkdir(parents=True, exist_ok=True)
    db = open_state(folder / 'turns.sqlite3', 0x43575431)
    db.row_factory = sqlite3.Row
    db.execute('CREATE TABLE IF NOT EXISTS web_turns (session TEXT PRIMARY KEY, id TEXT UNIQUE, prompt TEXT, baseline TEXT, '
               'check_unedited INTEGER, plan TEXT, selected TEXT, prompted INTEGER DEFAULT 0)')
    return db


def plan():
    if not PLAN.is_file() or PLAN.stat().st_size > 128_000:
        raise ValueError('请核对 settings/game-agent-playtest.json，格式见 .cocos-agent/web-playtest.md。')
    raw = PLAN.read_bytes()
    data = json.loads(raw)
    if not isinstance(data, dict) or not isinstance(data.get('steps'), list):
        raise ValueError('验收方案缺少 steps。')
    return hashlib.sha256(raw).hexdigest(), data


def bind(db, args):
    row = db.execute('SELECT prompt FROM web_turns WHERE id=?', (args.id,)).fetchone()
    if row is None:
        raise ValueError('该请求已结束或编号错误。请使用本会话最近的开工回执。')
    digest, data = plan()
    requirements = {text for step in data['steps'] for text in [step['requirement'], *step.get('alsoCovers', [])]}
    requirements.update(target['name'] for target in data.get('profilerHud', {}).get('targets', []))
    for name in args.steps:
        if not name.strip() or name not in requirements or name not in row['prompt']:
            raise ValueError(f'“{name}”须同时是本轮用户原文片段和已登记的步骤名称、alsoCovers 或 profilerHud 目标名称。')
    changed = db.execute('UPDATE web_turns SET plan=?, selected=?, prompted=0 WHERE id=?',
                         (digest, json.dumps(args.steps, ensure_ascii=False), args.id)).rowcount
    if not changed:
        raise ValueError('本轮已由新请求替代，请使用新请求编号。')
    db.execute("UPDATE command_sessions SET baseline='',phase='pending' WHERE id=? AND phase IN ('checked','halted','pending')", (args.id,))
    return {'request': args.id, 'plan_sha256': digest, 'requirements': args.steps}


def bind_hint(request):
    return ('有可玩内容后，由你按原需求生成或复用 settings/game-agent-playtest.json。'
            f'自行运行 {BIND} {request} "本轮原文中的步骤"（可列多项），再实际试玩。'
            '方案格式见 .cocos-agent/web-playtest.md。')


def transcript_time(value):
    if not isinstance(value, str) or not value.endswith('Z'):
        raise ValueError('Expected a UTC timestamp')
    return datetime.fromisoformat(value[:-1] + '+00:00').timestamp()


def response_interrupted(document, submitted):
    """Leave the native model response visible when PinK's latest model round failed."""
    try:
        stop_time = transcript_time(document['timestamp'])
        path = Path(document['transcript_path'])
        session = document['session_id']
        if not path.is_absolute() or path.name != f'{session}.jsonl' or path.parent.name != 'transcripts' or path.is_symlink():
            return False
        with path.open('rb') as stream:
            header = json.loads(stream.readline(16384))
            data = header['data']
            if (header['type'] != 'session.start' or data['version'] != 1
                    or data['producer'] != 'copilot-agent' or data['sessionId'] != session):
                return False
            header_end = stream.tell()
            offset = max(header_end, stream.seek(0, 2) - TRANSCRIPT_TAIL)
            stream.seek(offset)
            if offset > header_end:
                stream.readline(TRANSCRIPT_TAIL)
            tail = stream.read(TRANSCRIPT_TAIL)
        if not tail.endswith(b'\n'):
            return False
        turn = None
        for line in reversed(tail.splitlines()):
            record = json.loads(line)
            at = transcript_time(record['timestamp'])
            if at > stop_time:
                continue  # Another round may already have appended its events.
            if at < submitted:
                return False
            kind = record['type']
            if turn is None:
                if kind != 'assistant.turn_end':
                    return False
                turn = record['data']['turnId']
                if not isinstance(turn, str) or not turn:
                    return False
            elif kind == 'assistant.turn_start':
                # This PinK transcript records assistant.message for every successful model result,
                # even an empty success. The Stop event itself lacks the provider diagnostic.
                return record['data']['turnId'] == turn
            elif kind not in ('tool.execution_start', 'tool.execution_complete'):
                return False
    except (OSError, ValueError, TypeError, KeyError, OverflowError, RecursionError):
        pass  # Keep the normal gate if there is no complete, attributable transcript.
    return False


def stopped(message):
    return {'continue': False, 'stopReason': '试玩 UNVERIFIED。' + message}


def event(db, document):
    name = document.get('hook_event_name')
    if name not in ('UserPromptSubmit', 'Stop'):
        return {}
    session = document.get('session_id')
    if not isinstance(session, str) or not session or len(session) > 1024 or (document.get('cwd') and Path(document['cwd']).resolve() != ROOT):
        raise ValueError('请核对游戏工作区与本轮 Hook 会话。')
    session = hashlib.sha256(session.encode()).hexdigest()
    fingerprint = lambda: source_fingerprint(ROOT)
    if name == 'UserPromptSubmit':
        prompt = document.get('prompt')
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError('缺少本轮用户原文，请检查 UserPromptSubmit 事件。')
        request = uuid.uuid4().hex
        check_unedited = bool(GAME.search(prompt))
        current = fingerprint()
        # command_turn opens the write transaction. Publish its baseline and the request together.
        pink_command_preview.command_turn(db, name, request, lambda: current, None, 480, verify_unedited=check_unedited)
        old = db.execute('SELECT id FROM web_turns WHERE session=?', (session,)).fetchone()
        if old is not None:
            db.execute('DELETE FROM command_sessions WHERE id=?', (old['id'],))
        db.execute('INSERT OR REPLACE INTO web_turns (session,id,prompt,baseline,check_unedited) VALUES (?,?,?,?,?)',
                   (session, request, prompt, current, check_unedited))
        return {'hookSpecificOutput': {'hookEventName': name, 'additionalContext': '涉及玩法交付时先实现，再验收。' + bind_hint(request)}}
    row = db.execute('SELECT * FROM web_turns WHERE session=?', (session,)).fetchone()
    if row is None:
        return stopped('尚无本会话的 UserPromptSubmit。')
    request = row['id']
    if document.get('transcript_path'):
        turn = db.execute('SELECT submitted FROM command_sessions WHERE id=?', (request,)).fetchone()
        if turn and response_interrupted(document, turn['submitted']):
            return {}  # PinK owns the error details for its failed response.
    unchanged = row['baseline'] == fingerprint() if not row['plan'] else False
    if not row['check_unedited'] and not row['plan'] and unchanged:
        return {}
    try:
        digest, _ = plan()
    except (OSError, ValueError):
        digest = None
    if not row['plan'] or row['plan'] != digest:
        if row['prompted']:
            return stopped('本轮仍缺实际试玩证据。交付状态待验。')
        db.execute('UPDATE web_turns SET prompted=1 WHERE id=?', (request,))
        reason = ('Agent 需继续完成本轮任务。需要新增玩法时先做到可玩，再按开工指引自行准备并运行验收。'
                  if unchanged else 'Agent 需按开工指引自行核对当前试玩方案并实际验收。')
        return {'hookSpecificOutput': {'hookEventName': name, 'decision': 'block', 'reason': '试玩 UNVERIFIED。' + reason}}

    role_receipts = getattr(pink_command_preview, 'ROLE_RECEIPTS', False)
    role_options = {'receipt_uses_fingerprint': True} if role_receipts else {}

    def run():
        receipt = play(ROOT, 480, trigger='stop')
        if receipt['status'] == 'PASS':
            if receipt.get('plan_sha256') != digest:
                return 'UNVERIFIED', '浏览器实际使用的方案与本轮关联的方案不同。'
            if not role_receipts and receipt.get('source') != fingerprint():
                return 'UNVERIFIED', '浏览器实际使用的源码与当前游戏不同。'
        if role_receipts and receipt.get('plan_sha256') == digest:
            return receipt
        return pink_command_preview.verdict(receipt)

    result = pink_command_preview.command_turn(db, name, request, fingerprint, run, 480, repair_limit=3, **role_options)
    active = db.execute('SELECT id,plan FROM web_turns WHERE session=?', (session,)).fetchone()
    if active is None or active['id'] != request or active['plan'] != digest:
        return stopped('本次试玩期间已提交新请求或更换验收方案。')
    if result.get('systemMessage'):
        requirements = '、'.join(json.loads(row['selected']))
        return {'systemMessage': f'本轮已关联步骤的浏览器试玩 PASS。{requirements}。'}
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='operation')
    register = commands.add_parser('bind', help='Associate this turn with named steps in the current plan')
    register.add_argument('id')
    register.add_argument('steps', nargs='+')
    args = parser.parse_args()
    try:
        with state() as db:
            if args.operation == 'bind':
                result = bind(db, args)
            else:
                raw = sys.stdin.buffer.read(1_048_577)
                if len(raw) > 1_048_576:
                    raise ValueError('Hook 事件过大')
                result = event(db, json.loads(raw))
    except (OSError, ValueError, TypeError, AttributeError, KeyError, sqlite3.Error) as error:
        if args.operation == 'bind':
            parser.exit(2, f'{error}\n')
        result = stopped(str(error))
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    main()
