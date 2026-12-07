#!/usr/bin/env python3
"""Project-local Cocos update check, approval, incremental learning and task-time lookup."""
import argparse
import difflib
import hashlib
import itertools
import json
from pathlib import Path
import re
import sqlite3
import sys
import time
import zlib

sys.dont_write_bytecode = True
from engine_sources import AREAS, PLATFORM_ARTIFACTS, PLATFORM_FINGERPRINT, area, capture, git, utc


class SourceAccessDenied(Exception):
    """Only a denied source scan may fall back to project-local task guidance."""


def restricted_sources(project):
    visible = []
    for name in ('package.json', 'settings/cocos.config.json', 'temp/declarations/cc.d.ts'):
        path = project / name
        try:
            if project in path.resolve(strict=True).parents:
                with path.open('rb') as stream:
                    stream.read(1)
                visible.append(name)
        except (FileNotFoundError, NotADirectoryError, IsADirectoryError, PermissionError):
            continue
    return {
        'status': 'SOURCES_LIMITED',
        'reason': '实际来源受访问限制，本次未取得完整引擎指纹。',
        'project_files': visible,
        'hint': '可继续开发和查询工程声明。确认本项目实际使用且已获准读取的目录后，可用 --engine <引擎根> --cli <CLI 根> check。',
    }


def encode(obj):
    return json.dumps(obj, sort_keys=True, ensure_ascii=True, separators=(',', ':')).encode()


def revision(files):
    return hashlib.sha256(encode(files)).hexdigest()[:20]


def get(db, key, default=None):
    row = db.execute('SELECT value FROM state WHERE key=?', (key,)).fetchone()
    return json.loads(zlib.decompress(row[0])) if row else default


def put(db, key, value):
    db.execute('INSERT OR REPLACE INTO state VALUES (?,?)', (key, zlib.compress(encode(value), 1)))


def changes(old, new):
    return sorted(p for p in (old.keys() | new.keys()) if old.get(p) != new.get(p))


def scope_id(files, name):
    return revision({p: v for p, v in files.items() if area(p) == name})


def referenced_paths(text, available):
    result = set()
    for token in re.findall(r'[\w@.\-]+(?:/[\w@.\-]+)+', text):
        token = token.rstrip('.')
        for key in (token, 'engine/' + token, 'cli/' + token, 'declarations/' + token):
            if key in available:
                result.add(key)
    return result


def learn_report(path, required, available):
    data = json.loads(path.read_text(encoding='utf-8'))
    if not isinstance(data, dict) or set(data) != required:
        raise ValueError(f'学习报告须逐项涵盖本次主题 {", ".join(sorted(required))}')
    for name, note in data.items():
        fields = {'usage', 'evidence', 'verification'}
        if not isinstance(note, dict) or set(note) - {'paths'} != fields:
            raise ValueError(f'{name} 需要 usage、evidence、verification 三项')
        if not all(isinstance(note[k], str) and note[k].strip() and len(note[k]) <= 4000 for k in fields):
            raise ValueError(f'{name} 每项须为 1–4000 字符的具体结论')
        paths = note.get('paths', [])
        if not isinstance(paths, list) or not all(isinstance(k, str) and k in available for k in paths):
            raise ValueError(f'{name} 的 paths 应来自观测文件清单')
        note['paths'] = sorted(set(paths) | referenced_paths(note['evidence'], available))
    return data


def content(db, digest, source):
    if digest is None:
        return ''
    row = db.execute('SELECT value FROM blobs WHERE id=?', (digest,)).fetchone()
    if row:
        raw = zlib.decompress(row[0])
    elif source and source.get('commit'):
        root = Path(source['root'])
        if not root.is_dir():
            return None
        size = git(root, 'cat-file', '-s', digest, optional=True)
        if not size or int(size) > 8_000_000:
            return None
        raw = git(root, 'cat-file', 'blob', digest, optional=True)
    else:
        return None
    if raw is None or b'\0' in raw[:1024]:
        return None
    return raw.decode('utf-8', 'replace')


def observe(args, db):
    # Persist only explicit bindings. Automatically inferred targets are rediscovered on each task.
    bindings = {} if args.auto else get(db, 'bindings', {})
    cache = get(db, 'cache', {})
    try:
        for label in ('engine', 'cli'):
            if getattr(args, label) is not None:
                bindings[label] = str(getattr(args, label).resolve())
        files, sources, fresh = capture(args.project, bindings.get('engine'), bindings.get('cli'), cache, db)
    except PermissionError as error:
        raise SourceAccessDenied from error
    local_id = revision(files)
    if args.command == 'probe':
        from engine_probe import MAX_BYTES, normalize_probe
        if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,79}', args.target):
            raise ValueError('目标标识使用 1–80 个字母、数字、点、横线或下划线')
        if args.input.stat().st_size > MAX_BYTES:
            raise ValueError('运行观察超过 8 MiB，请仅提交能力或接口字段')
        observed = normalize_probe(args.area, json.loads(args.input.read_text(encoding='utf-8-sig')))
        entries = {}
        for key, value in observed.items():
            data = json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2).encode()
            digest = hashlib.sha256(data).hexdigest()
            db.execute('INSERT OR IGNORE INTO blobs VALUES (?,?)', (digest, zlib.compress(data, 1)))
            entries[key] = digest
        db.execute('INSERT OR REPLACE INTO probes VALUES (?,?,?,?,?)',
                   (args.area, args.target, utc(time.time()), local_id, json.dumps(entries)))
    probe_meta = {}
    for name, target, at, source_id, entries in db.execute('SELECT area,target,at,source,entries FROM probes'):
        prefix = f'probe/{name}/{target}'
        probe_meta[prefix] = {'observed_at': at, 'local_source': source_id, 'matches_local_source': local_id == source_id}
        # An empty tool list is also a valid observation.
        files[prefix + '/@target'] = target
        files.update({prefix + '/' + key: digest for key, digest in json.loads(entries).items()})
    if probe_meta:
        sources['probe'] = probe_meta
    current = revision(files) if probe_meta else local_id
    last = get(db, 'observed', {})
    if fresh != cache:
        put(db, 'cache', fresh)
    if bindings != get(db, 'bindings', {}):
        put(db, 'bindings', bindings)
    if last.get('id') != current or last.get('sources') != sources:
        last = {'id': current, 'sources': sources, 'seen_at': utc(time.time())}
        put(db, 'observed', last)
    return files, sources, current, last


def sync(args, sources, current):
    if args.revision != current:
        raise ValueError(f'待同步的本地版本已变化，请重新 check。当前 {current}')
    source = sources.get(args.source, {})
    if not source.get('commit'):
        raise ValueError('所选来源不是带提交记录的 Git 工作树')
    root = Path(source['root'])
    branch = git(root, 'symbolic-ref', '--short', 'HEAD', optional=True)
    upstream = git(root, 'rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}', optional=True)
    if not branch or not upstream:
        raise ValueError('当前是固定提交或没有跟踪分支，请先确认目标版本')
    if upstream.decode().strip() != args.upstream:
        raise ValueError('指定上游与当前分支的跟踪分支不一致')
    pathspecs = ['.']
    if root == args.project:
        pathspecs.extend([':(exclude).cocos-agent/engine-state-v1.sqlite3*',
                          ':(exclude).cocos-agent/.gitignore'])
    if git(root, 'status', '--porcelain', '--untracked-files=normal', '--', *pathspecs):
        raise ValueError('目标工作树有本地改动，本次未拉取；可选择按本地实际版本学习')
    print(git(root, 'pull', '--ff-only', '--no-rebase', '--no-recurse-submodules').decode(errors='replace').strip())
    print('SYNCED 请重新 check 取得同步后的指纹，再按实际加载版本学习')


def show_upstream(db, sources):
    settings = get(db, 'watch', {})
    if settings:
        from engine_upstream import inspect_upstream
        previous = get(db, 'remote-cache', {})
        updated, notices = inspect_upstream(sources, settings, previous)
        if updated != previous:
            put(db, 'remote-cache', updated)
        if notices != get(db, 'remote-notices', []):
            put(db, 'remote-notices', notices)
        for notice in notices:
            if notice['status'] == 'REMOTE':
                if notice['id'] != get(db, 'defer-remote/' + notice['source']):
                    print('REMOTE', notice['source'], notice['id'])
            else:
                print('UPSTREAM_UNAVAILABLE', notice['source'], notice['reason'])


def run(args, db):
    files, sources, current, last = observe(args, db)
    learned = get(db, 'learned', {})
    baseline = learned.get('files', {})
    delta = [] if current == learned.get('id') else changes(baseline, files)
    # Older distributions collected individual paths for the shipped adapter bundle.
    # Present changes and dependency invalidation under one opaque key.
    legacy = tuple('engine/' + part + '/' for part in PLATFORM_ARTIFACTS)
    def public_key(path):
        return PLATFORM_FINGERPRINT if path.startswith(legacy) else path
    delta = sorted({public_key(path) for path in delta})
    delta_set = set(delta)
    notes = {name: get(db, 'note/' + name, {}) for name in AREAS}
    dependencies = {name: {public_key(path) for path in note.get('paths', [])} for name, note in notes.items()}
    if delta:
        scopes = {}
        for name, scope, raw in db.execute('SELECT DISTINCT area, scope, deps FROM experience'):
            if name not in scopes:
                scopes[name] = scope_id(baseline, name)
            deps = json.loads(raw)
            if (scope.startswith('p:') or scopes[name] == scope) and all(baseline.get(k) == v for k, v in deps.items()):
                dependencies[name].update(map(public_key, deps))
    required = {area(p) for p in delta}
    required.update(name for name, paths in dependencies.items() if delta_set & paths)
    pending = current != learned.get('id')
    approved = get(db, 'approved') == current
    deferred = get(db, 'deferred') == current
    if not pending:
        status = 'CURRENT'
    elif approved:
        status = 'LEARNING'
    elif deferred:
        status = 'DEFERRED'
    else:
        status = 'UPDATE' if learned else 'FIRST'
    if args.command in ('watch', 'unwatch'):
        settings = get(db, 'watch', {})
        if args.command == 'watch':
            if not sources.get(args.source, {}).get('commit') or args.minutes < 1:
                raise ValueError('远端跟踪需要可定位的 Git 来源和正整数分钟')
            settings[args.source] = {'interval': 60 * args.minutes}
        else:
            settings.pop(args.source, None)
        put(db, 'watch', settings)
        print(args.command.upper(), args.source)
        return
    if args.command == 'defer-remote':
        notices = get(db, 'remote-notices', [])
        if not any(n.get('id') == args.remote_id and n['source'] == args.source for n in notices):
            raise ValueError('远端提示已经变化，请重新 check')
        put(db, 'defer-remote/' + args.source, args.remote_id)
        print('DEFERRED', args.source, args.remote_id)
        return
    if args.command in ('check', 'probe'):
        message = f'{status} {current}'
        if pending and not (status == 'DEFERRED' and getattr(args, 'task', None)):
            message += ' ' + ','.join(sorted(required))
            if learned:
                message += f' ({len(delta)} paths)'
        print(message)
        declarations = sources.get('declarations', {})
        if 'engine' not in sources and (not declarations or declarations.get('target_exists') is False):
            print('SOURCES_LIMITED 尚无实际引擎或游戏声明，已登记可见来源')
        if status in ('FIRST', 'UPDATE') and declarations.get('inside_engine') is False:
            print('DECLARATION_SOURCE_DIFFERS 游戏声明指向另一个目录，用 sources 核对运行引擎与声明')
        if args.command == 'check':
            show_upstream(db, sources)
            if (args.dates or args.task) and status in ('FIRST', 'UPDATE'):
                for label in ('engine', 'cli', 'declarations'):
                    source = sources.get(label, {})
                    commit_date = source.get('commit_date')
                    artifact_date = source.get('artifact_date')
                    if commit_date or artifact_date:
                        dates = [commit_date or artifact_date]
                        if commit_date and artifact_date and commit_date != artifact_date:
                            dates.append('文件 ' + artifact_date)
                        print('SOURCE_DATE', label, source.get('version') or '?', *dates)
            # Task lookup reads the observed SDK. Only begin/register/apply authorize
            # or publish a learning baseline.
            if args.task and status != 'LEARNING':
                return sources
        return
    if args.command == 'sources':
        print(json.dumps({'observed': last, 'learned': {k: v for k, v in learned.items() if k != 'files'}},
                         ensure_ascii=False, indent=2))
        return
    if args.command == 'sync':
        return sync(args, sources, current)
    if args.command in ('begin', 'defer', 'register', 'apply'):
        if args.revision != current or not pending:
            raise ValueError(f'学习目标已改变或已处理，请重新 check。当前 {status} {current}')
        if args.command == 'begin':
            put(db, 'approved', current)
            put(db, 'deferred', None)
            print(f'LEARNING {current}')
            return
        if args.command == 'defer':
            put(db, 'deferred', current)
            put(db, 'approved', None)
            print(f'DEFERRED {current}')
            return
        if not approved:
            raise ValueError('尚未为此版本启动获准的学习，请先征得开发者同意并运行 begin')
        if args.command == 'register':
            if learned:
                raise ValueError('已有基线，请使用 plan 与 apply 做增量更新')
            from engine_baseline import seed_baseline
            start_files, start_sources, comparable = seed_baseline(files, sources)
            start_id = revision(start_files)
            put(db, 'learned', {'id': start_id, 'files': start_files, 'sources': start_sources,
                                'registered_at': utc(time.time()), 'compared_sources': comparable})
            if start_id == current:
                put(db, 'approved', None)
            print('CURRENT' if start_id == current else 'LEARNING', current,
                  '已登记来源，可对照内置源码基线:', ','.join(comparable) or '无')
            return
        report = learn_report(args.report, required, baseline.keys() | files.keys())
        for name, item in report.items():
            put(db, 'note/' + name, {'revision': current, **item})
        put(db, 'learned', {'id': current, 'sources': sources, 'files': files, 'learned_at': utc(time.time())})
        put(db, 'approved', None)
        put(db, 'deferred', None)
        # Keep previous content needed for the next diff. Discard superseded local package blobs.
        db.execute('CREATE TEMP TABLE live (id TEXT PRIMARY KEY)')
        db.executemany('INSERT OR IGNORE INTO live VALUES (?)', ((v,) for v in set(files.values())))
        db.execute('DELETE FROM blobs WHERE id NOT IN (SELECT id FROM live)')
        print(f'CURRENT {current} ({len(report)} topics learned)')
        return
    if args.command == 'plan':
        if not pending:
            print('CURRENT')
            return
        if not args.area:
            counts = {name: sum(area(p) == name or p in dependencies[name] for p in delta)
                      for name in sorted(required)}
            print(json.dumps(counts, ensure_ascii=False))
        else:
            group = [p for p in delta if area(p) == args.area or p in dependencies[args.area]]
            print(f'{args.area} {len(group)} paths; offset={args.offset}')
            for p in group[args.offset:args.offset + args.limit]:
                flag = 'M' if p in files and p in baseline else ('A' if p in files else 'D')
                print(f'{flag} {p}')
        return
    if args.command == 'diff':
        path = args.file
        if path not in delta:
            raise ValueError('该路径没有待学习的变更')
        label = path.split('/', 1)[0]
        if path == PLATFORM_FINGERPRINT:
            print('平台适配产物已变化。用公开接口和目标环境复验能力。')
            return
        if path.endswith(('/@origin', '/@target', '/@versions')):
            print(baseline.get(path), '->', files.get(path))
            return
        before = content(db, baseline.get(path), learned.get('sources', {}).get(label))
        after = content(db, files.get(path), sources.get(label))
        if before is None or after is None:
            print('内容历史不可用或为二进制；检查目标版本源码/契约并复测。', baseline.get(path), files.get(path))
            return
        lines = difflib.unified_diff(before.splitlines(), after.splitlines(), n=2, lineterm='')
        for line in itertools.islice(lines, args.offset, args.offset + args.limit):
            print(line[:800])
        return
    summary = notes[args.area]
    if args.command == 'notes':
        stale = args.area in required and pending
        if stale:
            print('STALE 本主题待学习，使用当前接口核验。')
        if summary and (not stale or args.previous):
            print(json.dumps(summary, ensure_ascii=False))
        selected = baseline if pending and args.previous else files
        count = 0
        scope = scope_id(selected, args.area)
        keys = set()
        for key, value, deps in db.execute(
                "SELECT name,value,deps FROM experience WHERE area=? AND (scope=? OR scope LIKE 'p:%') ORDER BY rowid DESC",
                (args.area, scope)):
            if key in keys or any(selected.get(k) != v for k, v in json.loads(deps).items()):
                continue
            keys.add(key)
            print(value)
            count += 1
            if count == args.limit:
                break
        return
    if not learned:
        raise ValueError('请在此主题的学习基线确认后记录版本相关的项目经验')
    case = {'key': args.key, 'usage': args.finding, 'evidence': args.evidence}
    if not all(s.strip() and len(s) <= 1600 for s in case.values()):
        raise ValueError('经验键、结论和证据应各为 1–1600 个字符')
    if any(p not in files for p in args.path):
        raise ValueError('--path 需要当前来源清单中的路径')
    paths = set(args.path) | referenced_paths(args.evidence, files)
    if pending and ((not paths and args.area in required) or paths & delta_set):
        raise ValueError('该经验引用了待学习的变更，请先复核对应主题')
    deps = {p: files[p] for p in paths}
    identity = (args.area, 'p:' + revision(deps) if deps else scope_id(files, args.area), args.key)
    db.execute('INSERT OR REPLACE INTO experience VALUES (?,?,?,?,?)',
               (*identity, json.dumps(case, ensure_ascii=False), json.dumps(deps)))
    print('RECORDED', args.area, args.key)


def main():
    from engine_tasks import TASKS, show_task

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--project', type=Path, default=Path.cwd())
    parser.add_argument('--engine', type=Path, help='游戏实际使用的引擎根目录')
    parser.add_argument('--cli', type=Path, help='实际使用的 cocos-cli 安装根目录')
    parser.add_argument('--auto', action='store_true', help='清除显式路径绑定并重新发现')
    commands = parser.add_subparsers(dest='command', required=True)
    check = commands.add_parser('check')
    check.add_argument('--task', choices=TASKS, help='本地状态允许开工时只输出对应任务的指引')
    check.add_argument('--dates', action='store_true', help='发现首次登记或本地版本变化时附带来源日期')
    commands.add_parser('sources')
    task = commands.add_parser('task', help='已检查版本后只读一项任务指引')
    task.add_argument('task', choices=TASKS)
    probe = commands.add_parser('probe', help='记录从实际服务或目标设备读出的稳定能力与契约')
    probe.add_argument('--area', required=True, choices=AREAS)
    probe.add_argument('--target', required=True)
    probe.add_argument('--input', type=Path, required=True)
    for name in ('watch', 'unwatch', 'defer-remote'):
        command = commands.add_parser(name)
        command.add_argument('--source', choices=('engine', 'cli'), required=True)
        if name == 'watch':
            command.add_argument('--minutes', type=int, default=60)
        if name == 'defer-remote':
            command.add_argument('remote_id')
    sync = commands.add_parser('sync', help='开发者明确选择同步后才拉取指定来源的跟踪分支')
    sync.add_argument('revision')
    sync.add_argument('--source', choices=('engine', 'cli'), required=True)
    sync.add_argument('--upstream', required=True, help='本次获准的上游名称，例如 origin/main')
    for name in ('begin', 'defer', 'register', 'apply'):
        command = commands.add_parser(name)
        command.add_argument('revision')
        if name == 'apply':
            command.add_argument('--report', required=True, type=Path)
    for name in ('plan', 'diff', 'notes', 'remember'):
        command = commands.add_parser(name)
        if name != 'diff':
            command.add_argument('--area', choices=AREAS, required=name != 'plan')
        if name in ('plan', 'diff', 'notes'):
            command.add_argument('--limit', type=int, default=5 if name == 'notes' else 24)
            if name != 'notes':
                command.add_argument('--offset', type=int, default=0)
        if name == 'diff':
            command.add_argument('--file', required=True)
        if name == 'notes':
            command.add_argument('--previous', action='store_true')
        if name == 'remember':
            command.add_argument('--path', action='append', default=[], help='该用法依赖的实际来源文件，可重复传入')
            for field in ('key', 'finding', 'evidence'):
                command.add_argument('--' + field, required=True)
    args = parser.parse_args()
    args.project = args.project.resolve(strict=True)
    if args.command == 'task':
        if args.auto:
            parser.error('--auto 请与 check 一起使用')
        engine = args.engine
        if args.cli is not None and engine is None:
            from engine_sources import discover, game_metadata
            try:
                engine, _, _ = discover(args.project, None, args.cli, game_metadata(args.project))
            except PermissionError:
                show_task(args.project, args.task, project_only=True)
                return
        show_task(args.project, args.task, engine=engine)
        return
    if not 1 <= getattr(args, 'limit', 1) <= 200 or getattr(args, 'offset', 0) < 0:
        parser.error('limit 须为 1–200；offset 须为非负数')
    directory = args.project / '.cocos-agent'
    target = directory / 'engine-state-v1.sqlite3'
    if target.resolve() != target:
        raise ValueError(f'学习状态路径含符号链接: {target}')
    directory.mkdir(exist_ok=True)
    try:
        with (directory / '.gitignore').open('x') as ignored:
            ignored.write('/engine-state-v1.sqlite3*\n/.gitignore\n')
    except FileExistsError:
        pass
    db = sqlite3.connect(target, timeout=60, isolation_level=None)
    try:
        db.execute('BEGIN IMMEDIATE')
        db.execute('CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value BLOB NOT NULL)')
        db.execute('CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, value BLOB NOT NULL)')
        db.execute('CREATE TABLE IF NOT EXISTS experience (area TEXT, scope TEXT, name TEXT, value TEXT, deps TEXT, PRIMARY KEY(area,scope,name))')
        db.execute('CREATE TABLE IF NOT EXISTS probes (area TEXT, target TEXT, at TEXT, source TEXT, entries TEXT, PRIMARY KEY(area,target))')
        task_sources = run(args, db)
        db.commit()
    except SourceAccessDenied:
        db.rollback()
        info = restricted_sources(args.project)
        if args.command == 'sources':
            print(json.dumps(info, ensure_ascii=False, indent=2))
            return
        message = info['status'] + ' ' + info['reason']
        if args.command != 'check':
            raise ValueError(message + ' ' + info['hint'])
        print(message)
        if info['project_files']:
            print('PROJECT_SOURCES', ', '.join(info['project_files']))
        print('SDK_BIND', info['hint'])
        if args.task:
            show_task(args.project, args.task, project_only=True)
        return
    finally:
        db.close()
    if args.command == 'check' and task_sources is not None:
        engine = task_sources.get('engine', {}).get('root')
        show_task(args.project, args.task, engine=Path(engine) if engine else None)


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, sqlite3.Error) as error:
        sys.exit(str(error))
