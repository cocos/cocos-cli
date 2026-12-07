"""Bind a PinK turn to the exact Web playtest plan verified by the project client."""
import argparse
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
from pink_command_preview import command_turn, verdict
from web_source import open_state, source_fingerprint
from pink_project_preview import play

GAME = re.compile(r'(?:制作|开发|做|创建|修复?|完成|修改|实现|交付|验收|试玩|玩通).{0,35}(?:游戏|玩法|关卡|跳跃|射击|碰撞|可玩)|'
                  r'(?:游戏|玩法|关卡).{0,30}(?:修复|交付|验收|试玩|玩通)|'
                  r'\b(?:make|create|build|fix|finish|test|playtest)\b.{0,50}\b(?:game|gameplay|level|playable)\b', re.I)
ENTRY = '.cocos-agent/web-request.py'
BIND = f'python3 -B {ENTRY} bind'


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
    return (f'按本轮原需求补齐 settings/game-agent-playtest.json；完成后运行 {BIND} {request} "本轮原文中的步骤"'
            '（可列多项），再运行项目试玩。用已有步骤时可直接关联。重要目标或操作提示需看清时登记 profilerHud。格式见 .cocos-agent/web-playtest.md。')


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
        command_turn(db, name, request, lambda: current, None, 480, verify_unedited=check_unedited)
        old = db.execute('SELECT id FROM web_turns WHERE session=?', (session,)).fetchone()
        if old is not None:
            db.execute('DELETE FROM command_sessions WHERE id=?', (old['id'],))
        db.execute('INSERT OR REPLACE INTO web_turns (session,id,prompt,baseline,check_unedited) VALUES (?,?,?,?,?)',
                   (session, request, prompt, current, check_unedited))
        return {'hookSpecificOutput': {'hookEventName': name, 'additionalContext': '涉及玩法交付时，' + bind_hint(request)}}
    row = db.execute('SELECT * FROM web_turns WHERE session=?', (session,)).fetchone()
    if row is None:
        return stopped('尚无本会话的 UserPromptSubmit。')
    request = row['id']
    if not row['check_unedited'] and not row['plan'] and row['baseline'] == fingerprint():
        return {}
    try:
        digest, _ = plan()
    except (OSError, ValueError):
        digest = None
    if not row['plan'] or row['plan'] != digest:
        reason = '本轮请求缺少对应当前方案的关联。' + bind_hint(request)
        if row['prompted']:
            return stopped(reason)
        db.execute('UPDATE web_turns SET prompted=1 WHERE id=?', (request,))
        return {'hookSpecificOutput': {'hookEventName': name, 'decision': 'block', 'reason': '试玩 UNVERIFIED。' + reason}}

    def run():
        receipt = play(ROOT, 480, trigger='stop')
        if receipt['status'] == 'PASS' and receipt.get('plan_sha256') != digest:
            return 'UNVERIFIED', '浏览器实际使用的方案与本轮关联的方案不同。'
        if receipt['status'] == 'PASS' and receipt.get('source') != fingerprint():
            return 'UNVERIFIED', '浏览器实际使用的源码与当前游戏不同。'
        return verdict(receipt)

    result = command_turn(db, name, request, fingerprint, run, 480, repair_limit=3)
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
