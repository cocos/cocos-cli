"""Local Web playtest. The installer embeds tool locations and browser code in the pinned client."""
import functools
import hashlib
import http.server
import json
import os
from pathlib import Path
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import uuid

# INSTALLER_BINDINGS

ROOT = Path(__file__).resolve().parent
PLAN = ROOT / 'settings/game-agent-playtest.json'
GUIDE = '.cocos-agent/web-playtest.md'
ARTIFACTS = ROOT / 'temp/game-agent-web'
CODE = {'PASS': 0, 'FAIL': 1, 'UNVERIFIED': 2}


def receipt(status, stage, diagnostic='', **details):
    return {'status': status, 'exit_code': CODE[status], 'stage': stage, 'diagnostic': diagnostic, 'scope': 'plan',
            'execution': 'NOT_STARTED', 'reused': False, 'build_exit_code': None, 'browser_exit_code': None,
            'sdk_initialization': None, **details}


def capture(args, **kw):
    return subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, text=True, errors='replace', **kw)


# INSTALLER_SOURCE


def sha(data):
    return hashlib.sha256(data).hexdigest()


def sdk_initialization(project):
    # Split CLI writes this after the engine has actually initialized in this build's project.
    path = project / 'temp/engine-sdk.json'
    try:
        if path.is_symlink() or path.stat().st_size > 16_384:
            return None
        data = json.loads(path.read_bytes())
        if data['schemaVersion'] != 1 or data['status'] != 'initialized':
            return None
        report = {'initializedAt': data['initializedAt']}
        for name in ('cli', 'engine'):
            entry = data[name]
            if not all(isinstance(entry[key], str) and entry[key] for key in ('path', 'version')):
                return None
            report[name] = {key: entry[key] for key in ('path', 'version', 'revision', 'source') if key in entry}
        return report
    except (OSError, ValueError, KeyError, TypeError):
        return None


def build_diagnostic(log):
    lines = re.sub(r'\x1b\[[0-9;]*m', '', log).splitlines()
    if 'Non-assets TypeScript errors detected' in log:
        # This warning can print TS errors before the builder reports the task that actually failed.
        for i, line in enumerate(lines):
            if re.search(r'\bexecute-task .+ failed with code\b', line, re.I):
                reason = next((value.strip() for value in lines[i+1:i+5] if value.strip().startswith('Reason:')), '')
                if reason:
                    return (line.strip() + '\n' + reason)[:1300]
    error = re.compile(r'\b(?:TypeError|ReferenceError|SyntaxError|ERROR|Error:|EFX\d+|TS\d{4})\b', re.I)
    for i, line in enumerate(lines):
        if line.strip() and error.search(line):
            # Babel places the offending source and caret after surrounding lines.
            for pos in range(i+1, min(i+9, len(lines))):
                if re.match(r'^\s*>\s*\d+\s*\|', lines[pos]):
                    return '\n'.join([line[:900], *lines[pos:pos+2]])[:1300]
            return '\n'.join(lines[i:i+3])[:1300]
    return '\n'.join(lines[-5:])[:1300] or 'Cocos SDK build did not produce an index.html'


def effect_import_error(log, requested, runtime):
    """Match the compiler's asset to the requested file or a named failed runtime load."""
    requested = Path(requested).name.casefold() if requested else ''
    for line in log.splitlines():
        plain = re.sub(r'\x1b\[[0-9;]*m', '', line)
        found = re.search(r'([^/\\]+?\.effect)\s+-.*?\bEFX\d+\b', plain, re.I)
        if not found:
            continue
        name = re.sub(r'^ERROR\s+', '', found[1].strip(), flags=re.I)
        missing = re.search(r"(?:doesn.t contain|failed to load|cannot find)\b[^\n]*?"
                            + re.escape(Path(name).stem) + r"(?![\w.-])", runtime, re.I)
        if name.casefold() == requested or missing:
            return plain.strip()[:1200]
    return ''


class Files(http.server.SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass

    def do_GET(self):
        if self.path == '/favicon.ico' and not (Path(self.directory) / 'favicon.ico').exists():
            self.send_response(204)
            self.end_headers()
        else:
            super().do_GET()


def copy_project(shadow, node):
    shadow.mkdir()
    for name in ('assets', 'settings', 'profiles', 'extensions', 'build-templates', 'preview-template',
                 'package.json', 'tsconfig.json', 'project.json', 'cocos.config.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'):
        src = ROOT / name
        if src.is_dir():
            shutil.copytree(src, shadow / name)
        elif src.is_file():
            shutil.copyfile(src, shadow / name)
    modules = ROOT / 'node_modules'
    if not modules.is_dir():
        return
    dependency_link = shadow / 'node_modules'
    if sys.platform != 'win32':
        dependency_link.symlink_to(modules, target_is_directory=True)
        return
    # A local directory junction avoids requiring Windows symlink privileges.
    junction = "require('node:fs').symlinkSync(process.argv[1], process.argv[2], 'junction')"
    result = capture([node, '-e', junction, '--', str(modules), str(dependency_link)], timeout=15)
    if result.returncode == 0:
        try:
            if dependency_link.is_dir():
                return
        except OSError as error:
            diagnostic = str(error)
        else:
            diagnostic = '目录联接目标不可用'
        dependency_link.rmdir()
    else:
        diagnostic = result.stderr.strip() or result.stdout.strip() or f'Node 退出码 {result.returncode}'
    # Keep symbolic links available for locations such as network shares that cannot use a junction.
    try:
        dependency_link.symlink_to(modules, target_is_directory=True)
    except OSError as error:
        raise OSError(f'无法在试玩副本中连接 node_modules。目录联接：{diagnostic}。符号链接：{error}') from error


def run():
    if not PLAN.is_file():
        return receipt('UNVERIFIED', 'plan', f'请根据用户原需求编写 {PLAN.relative_to(ROOT)}，逐项核对玩家输入和可观察变化。格式见 {GUIDE}。')
    if PLAN.stat().st_size > 128_000:
        raise ValueError('验收方案超过 128 KB')
    plan_bytes = PLAN.read_bytes()
    plan = json.loads(plan_bytes)
    source = source_fingerprint(ROOT)
    bindings = TOOLS if TOOLS is not None else locate_tools(ROOT)
    sdk, node, playwright, chrome = (bindings[k] for k in ('sdk','node','playwright','chrome'))
    cli = Path(sdk) / 'dist/cli.js'
    if not cli.is_file():
        return receipt('UNVERIFIED', 'setup', '已绑定 SDK 缺少 dist/cli.js，请检查开发机 SDK。')
    explicit = bindings.get('engine_override')
    if not explicit and split_engine_selection(sdk):
        explicit = os.environ.get('COCOS_ENGINE_ROOT')
    selection = selected_engine(ROOT, sdk, node, explicit)
    engine = Path(selection['path'])
    engine_manifest = engine / 'package.json'
    if ARTIFACTS.resolve() != ARTIFACTS:
        raise ValueError('试玩状态目录不能使用符号链接')
    ARTIFACTS.mkdir(parents=True, exist_ok=True)
    identity = sha((source + sha(plan_bytes) + sha(Path(__file__).read_bytes()) + sha(cli.read_bytes())
                    + sha(engine_manifest.read_bytes()) + json.dumps(bindings, sort_keys=True)
                    + json.dumps(selection, sort_keys=True)).encode())
    with tempfile.TemporaryDirectory(prefix='work-', dir=ARTIFACTS) as tmp:
        tmp = Path(tmp)
        runner = tmp / 'replay.cjs'
        runner.write_text(BROWSER_SCRIPT, encoding='utf-8')
        (tmp/'hud.cjs').write_text(HUD_SCRIPT, encoding='utf-8')
        local_plan = tmp / 'plan.json'
        local_plan.write_bytes(plan_bytes)
        validate = capture([node, str(runner), str(local_plan)], timeout=15)
        if validate.returncode:
            return receipt('UNVERIFIED','plan',f'请核对 {PLAN.relative_to(ROOT)} 和 {GUIDE}。'+validate.stderr.strip()[:500])
        scenes = []
        for name in dict.fromkeys([plan['scene'], *plan.get('extraScenes', [])]):
            scene = ROOT / name
            meta = Path(str(scene)+'.meta')
            if not scene.is_file() or not meta.is_file():
                return receipt('UNVERIFIED','plan',f'请核对工程场景及其 .meta：{name}')
            scenes.append({'url':'db://'+name,'uuid':json.loads(meta.read_bytes())['uuid']})
        # Cache only immediate duplicate calls against the same source, plan and installed client.
        last = ARTIFACTS / 'latest.json'
        writable_cache = not last.exists() and not last.is_symlink()
        if last.is_file() and not last.is_symlink() and last.stat().st_nlink == 1:
            try:
                known = json.loads(last.read_bytes())
                writable_cache = isinstance(known, dict) and set(known) == {'key', 'result', 'artifacts'}
            except (OSError,ValueError):
                pass
        if writable_cache and last.is_file() and time.time()-last.stat().st_mtime < 120:
            try:
                previous = json.loads(last.read_bytes())
                result = previous['result']
                folder = (ROOT / result['evidence']).parent
                if (previous['key'] == identity and folder.parent == ARTIFACTS and folder.name.startswith('run-')
                        and result['source'] == source and result['plan_sha256'] == sha(plan_bytes)
                        and result['status'] in ('PASS', 'FAIL') and previous['artifacts']
                        and all(name == Path(name).name and sha((folder / name).read_bytes()) == digest
                                for name, digest in previous['artifacts'].items())):
                    return dict(result, reused=True)
            except (OSError, ValueError, KeyError, TypeError):
                pass
        # Only prune our own known files. Keep foreign runs and developer annotations intact.
        owned = []
        for folder in ARTIFACTS.glob('run-*'):
            if folder.is_symlink() or not folder.is_dir():
                continue
            marker = folder / '.web-playtest-run'
            if marker.is_file() and not marker.is_symlink() and marker.read_bytes() == b'cocos-web-playtest-v1':
                owned.append(folder)
        owned.sort(key=lambda p:p.stat().st_mtime, reverse=True)
        for old in owned[4:]:
            if time.time()-old.stat().st_mtime <= 480:
                continue
            files = list(old.iterdir())
            if all(p.is_file() and not p.is_symlink() and re.fullmatch(r'\.web-playtest-run|build\.log|browser\.json|start\.png|step-\d+\.png|hud-(?:player|reference-on|reference-off|reference-restored|node-\d+-hidden)\.png', p.name) for p in files):
                for path in files:
                    path.unlink(missing_ok=True)
                try:
                    old.rmdir()
                except OSError:
                    pass
        try:
            with socket.socket() as test_socket:
                test_socket.bind(('127.0.0.1', 0))
        except OSError as error:
            return receipt('UNVERIFIED','setup',f'当前环境无法启动回环预览：{error}。请维护者在此受信任项目的本地终端启动 python3 -B bench-preview.py --serve，再从 PinK 试玩。')
        out = Path(tempfile.mkdtemp(prefix='run-', dir=ARTIFACTS))
        (out / '.web-playtest-run').write_bytes(b'cocos-web-playtest-v1')
        shadow = tmp / 'game'
        copy_project(shadow, node)
        if source_fingerprint(shadow) != source or (shadow/'settings/game-agent-playtest.json').read_bytes() != plan_bytes:
            return receipt('UNVERIFIED','build','试玩副本与本次源码或方案不同，请验证当前版本。')
        # Importing may generate .meta and temp/library files. All SDK writes to the game occur in this copy.
        build = {'buildPath':str(tmp / 'out'), 'outputName':'web', 'debug':True,
                 'scenes':scenes, 'startScene':scenes[0]['uuid']}
        build_config = tmp / 'build.json'
        build_config.write_text(json.dumps(build))
        dest = tmp / 'out/web'
        log = out / 'build.log'
        env = os.environ.copy()
        env['PATH'] = os.pathsep.join([str(Path(node).parent), str(Path(sdk) / 'node_modules/.bin'), env.get('PATH','')])
        for variable in ('TMPDIR', 'TMP', 'TEMP'):
            env[variable] = str(tmp)
        command = [node, str(cli)]
        if split_engine_selection(sdk):
            command.extend(['--engine-path', str(engine)])
        command.extend(['build', '--project', str(shadow), '--platform', 'web-mobile', '--build-config', str(build_config)])
        build_log = str(log.relative_to(ROOT))
        details = {'source':source, 'plan_sha256':sha(plan_bytes), 'sdk':sdk, 'engine':str(engine),
                   'evidence':build_log, 'build_evidence':build_log, 'execution':'FAILED'}
        try:
            with log.open('wb') as stream:
                job = subprocess.run(command, cwd=sdk, stdin=subprocess.DEVNULL,
                                     stdout=stream, stderr=subprocess.STDOUT, timeout=300, env=env)
        except (OSError, subprocess.SubprocessError) as error:
            return receipt('UNVERIFIED','build',str(error)[:1000], sdk_initialization=sdk_initialization(shadow), **details)
        details.update(build_exit_code=job.returncode, sdk_initialization=sdk_initialization(shadow))
        if job.returncode or not (dest / 'index.html').is_file():
            diagnostic = build_diagnostic(log.read_text(errors='replace'))
            infrastructure = re.search(r'EPERM|EACCES|operation not permitted|permission denied|Cannot find platform register info|module not found.*node_modules', diagnostic, re.I)
            return receipt('UNVERIFIED' if infrastructure else 'FAIL','build',diagnostic,**details)
        required = (plan.get('meshEffect') or {}).get('asset')
        effect_uuid = ''
        if required:
            effect_meta = shadow / (required+'.meta')
            if not (shadow/required).is_file() or not effect_meta.is_file():
                return receipt('UNVERIFIED','plan',f'请核对 meshEffect 指定的工程资源：{required}',**details)
            effect_uuid = json.loads(effect_meta.read_bytes()).get('uuid','')
            if not effect_uuid:
                return receipt('FAIL','build',f'目标 Effect 没有导入 UUID：{required}',**details)
        with http.server.ThreadingHTTPServer(('127.0.0.1',0), functools.partial(Files,directory=str(dest))) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                url = f'http://127.0.0.1:{server.server_port}/'
                replay = capture([node, str(runner), str(local_plan), url, str(out), playwright, chrome, effect_uuid], timeout=110, env=env)
            except (OSError, subprocess.SubprocessError) as error:
                return receipt('UNVERIFIED','browser',str(error)[:1000], **details)
            finally:
                server.shutdown()
                thread.join()
        details['browser_exit_code'] = replay.returncode
        evidence = out / 'browser.json'
        if not evidence.is_file():
            return receipt('UNVERIFIED','browser',replay.stderr.strip()[:1000] or '浏览器没有生成回执', **details)
        report = json.loads(evidence.read_bytes())
        details['evidence'] = str(evidence.relative_to(ROOT))
        if CODE[report['status']] != replay.returncode:
            return receipt('UNVERIFIED','browser','浏览器进程退出码和报告不一致', **details)
        details['execution'] = 'COMPLETED'
        result = receipt(report['status'], 'browser', report['diagnostic'][:1500], **details)
        if required or report['status'] != 'PASS':
            compiler_error = effect_import_error(log.read_text(errors='replace'),required,report['diagnostic'])
            if compiler_error:
                result = receipt('FAIL','build',compiler_error,browser_diagnostic=report['diagnostic'][:800], **details)
        if source != source_fingerprint(ROOT):
            return receipt('UNVERIFIED','browser','试玩期间游戏源码或验收方案变化，请验证最新版本。', **details)
        if not writable_cache:
            return result
        with tempfile.NamedTemporaryFile('w', dir=ARTIFACTS, delete=False) as pending:
            names = ['browser.json', 'build.log', *report['screenshots']]
            artifacts = {name:sha((out/name).read_bytes()) for name in names}
            json.dump({'key':identity,'result':result,'artifacts':artifacts},pending, ensure_ascii=False)
        Path(pending.name).replace(last)
        return result


def checked_run():
    try:
        return run()
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        return receipt('UNVERIFIED','setup',str(error)[:1000] or type(error).__name__)


def host_db():
    if ROOT / 'temp/game-agent-web' != ARTIFACTS.resolve():
        raise ValueError('试玩状态目录不能使用符号链接')
    return open_state(ARTIFACTS / 'host.sqlite3', 0x43574831)


def lease(db):
    return db.execute('SELECT owner,heartbeat FROM host WHERE id=1').fetchone()


def serve():
    pin = ROOT/'.cocos-agent/preview-client.sha256'
    loaded = sha(Path(__file__).read_bytes())
    if not pin.is_file() or pin.read_text().strip() != loaded:
        raise ValueError('请核对维护者登记的客户端后启动宿主')
    def same_client():
        try:
            return pin.read_text().strip() == loaded and sha(Path(__file__).read_bytes()) == loaded
        except OSError:
            return False

    if ARTIFACTS.resolve() != ARTIFACTS:
        raise ValueError('试玩状态目录不能使用符号链接')
    ARTIFACTS.mkdir(parents=True,exist_ok=True)
    owner = uuid.uuid4().hex
    with host_db() as db:
        db.execute('CREATE TABLE IF NOT EXISTS host (id INTEGER PRIMARY KEY, owner TEXT, heartbeat REAL)')
        db.execute('CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY, owner TEXT, created REAL, result TEXT)')
        db.execute('BEGIN IMMEDIATE')
        row = lease(db)
        if row and row[1] > time.time()-12:
            raise ValueError('本工程已有活动试玩宿主')
        db.execute('DELETE FROM requests')
        db.execute('INSERT OR REPLACE INTO host VALUES (1,?,?)',(owner,time.time()))
        db.commit()
        stop = threading.Event()
        def heartbeat():
            with host_db() as pulse:
                while not stop.wait(2):
                    pulse.execute('UPDATE host SET heartbeat=? WHERE id=1 AND owner=?',(time.time(),owner))
                    pulse.commit()
        thread = threading.Thread(target=heartbeat,daemon=True)
        thread.start()
        print(f'Web 试玩宿主已就绪，仅服务 {ROOT}。Ctrl+C 结束。',flush=True)
        try:
            while lease(db)[0] == owner:
                job = db.execute('SELECT id FROM requests WHERE owner=? AND result IS NULL AND created>? ORDER BY created LIMIT 1',
                                 (owner,time.time()-450)).fetchone()
                if not job:
                    time.sleep(.2)
                    continue
                result = checked_run() if same_client() else None
                if result is None or not same_client():
                    result = receipt('UNVERIFIED','host','已登记客户端发生变化，请维护者重启本工程试玩宿主。')
                result['transport'] = 'project-host'
                db.execute('UPDATE requests SET result=? WHERE id=? AND owner=?',
                           (json.dumps(result,ensure_ascii=False),job[0],owner))
                db.execute('DELETE FROM requests WHERE created<?',(time.time()-480,))
                db.commit()
        finally:
            stop.set()
            thread.join(4)
            db.execute('DELETE FROM host WHERE owner=?',(owner,))


def request_or_run():
    if not (ARTIFACTS/'host.sqlite3').is_file():
        return checked_run()
    with host_db() as db:
        row = lease(db)
        if not row or row[1] < time.time()-12:
            return checked_run()
        request = uuid.uuid4().hex
        db.execute('INSERT INTO requests VALUES (?,?,?,NULL)',(request,row[0],time.time()))
        db.commit()
        end = time.monotonic()+450
        try:
            while time.monotonic() < end:
                response = db.execute('SELECT result FROM requests WHERE id=?',(request,)).fetchone()
                if response and response[0]:
                    return json.loads(response[0])
                active = lease(db)
                if not active or active[0] != row[0] or active[1] < time.time()-12:
                    return receipt('UNVERIFIED','host','本工程的授权试玩宿主已断开')
                time.sleep(.2)
            return receipt('UNVERIFIED','host','等待项目试玩宿主超时')
        finally:
            db.execute('DELETE FROM requests WHERE id=?',(request,))


if __name__ == '__main__':
    try:
        if sys.argv[1:] == ['--serve']:
            serve()
            sys.exit(0)
        result = request_or_run()
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, ValueError, KeyError, sqlite3.Error) as error:
        result = receipt('UNVERIFIED','host',str(error)[:1000] or type(error).__name__)
    print(json.dumps(result, ensure_ascii=True))
    sys.exit(result['exit_code'])
