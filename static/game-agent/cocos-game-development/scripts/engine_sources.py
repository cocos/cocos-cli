"""Fingerprint local Cocos inputs. Git supplies clean blob IDs; hash loose artifacts on change."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import zlib
from datetime import datetime, timezone

from engine_selection import find_cli, read_tool_profile, same_sdk, selected_engine, split_engine_selection

SKIP_DIRS = {'node_modules', '__pycache__', 'build', 'builds', 'coverage', 'library'}
ENGINE_ARTIFACTS = ('bin/.declarations', 'bin/.editor', 'bin/.cache/dev-cli', 'bin/adapter', 'bin/temp')
PLATFORM_ARTIFACTS = ('pal', '@types/pal')
PLATFORM_FINGERPRINT = 'engine/@platform-runtime'
CLI_ARTIFACTS = ('dist', 'packages/cocos-cli-types', 'packages/platforms', 'packages/asset-db/dist',
                 'packages/cc-module/dist', 'packages/engine-compiler/dist')
AREAS = ('api', 'gameplay', 'scene', 'effect', 'render', 'gfx', 'profiler', 'platform', 'cli', 'mcp', 'engine')


def utc(timestamp):
    return datetime.fromtimestamp(timestamp, timezone.utc).isoformat(timespec='seconds')


def source_mode(path):
    # Path.is_file/is_dir may suppress EACCES as well as ENOENT on newer Python.
    # A missing optional input is valid. A hidden input invalidates the scan.
    try:
        return path.stat().st_mode
    except (FileNotFoundError, NotADirectoryError):
        return 0


def source_file(path):
    return stat.S_ISREG(source_mode(path))


def source_dir(path):
    return stat.S_ISDIR(source_mode(path))


def children(directory):
    if source_dir(directory):
        yield from directory.iterdir()


def area(key):
    source, _, path = key.partition('/')
    path = '/' + path.lower()
    if source == 'probe':
        return path.split('/')[1]
    if source == 'project':
        return 'profiler' if 'profiler' in path else 'api'
    if source == 'declarations' or path.endswith('.d.ts') and '/mcp/' not in path:
        return 'api'
    if '/mcp/' in path:
        return 'mcp'
    if 'profiler' in path or '/profiling/' in path:
        return 'profiler'
    if path.endswith(('.effect', '.chunk', '.glsl', '.vert', '.frag')) or '/effect' in path or '/shader' in path:
        return 'effect'
    if '/gfx' in path or '/renderer/gfx' in path:
        return 'gfx'
    if key == PLATFORM_FINGERPRINT or '/platform' in path or '/adapter/' in path:
        return 'platform'
    if any(s in path for s in ('/scene', '/prefab', '/asset-db', '/serialization')):
        return 'scene'
    if any(s in path for s in ('/render', '/pipeline', '/material', '/post-process')):
        return 'render'
    if source == 'cli':
        return 'cli'
    if '/exports/' in path or 'cc.config.' in path:
        return 'api'
    if '/cocos/' in path:
        return 'gameplay'
    return 'engine'


def git(root, *args, optional=False):
    result = subprocess.run(['git', '--no-optional-locks', '-C', str(root), *args],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                            env={**os.environ, 'GIT_NO_LAZY_FETCH': '1', 'GIT_TERMINAL_PROMPT': '0'})
    if result.returncode and not optional:
        raise ValueError(result.stderr.decode(errors='replace').strip() or 'Git 读取失败')
    return None if result.returncode else result.stdout


def game_metadata(project):
    manifest = project / 'package.json'
    has_settings = source_dir(project / 'settings')
    has_assets = source_dir(project / 'assets')
    if not source_file(manifest) or not (has_settings or has_assets):
        return {}
    info = json.loads(manifest.read_text(encoding='utf-8-sig'))
    if not isinstance(info, dict):
        return {}
    pink = info.get('pink')
    # PinK creates assets and package.json before the SDK initializes settings.
    if has_settings or (isinstance(pink, dict) and pink.get('from') == 'pink' and has_assets):
        return info
    return {}


def discover(project, engine, cli, info):
    wrapper = project / 'temp/declarations/cc.d.ts'
    declared = None
    if source_file(wrapper):
        match = re.search(r'<reference\s+path=["\']([^"\']*cc\.d\.ts)["\']',
                          wrapper.read_text(encoding='utf-8-sig', errors='replace')[:16384])
        if match:
            declared = (wrapper.parent / match[1]).resolve()
    profile = None
    cli = cli or os.getenv('COCOS_AGENT_SDK') or os.getenv('COCOS_CLI_ROOT')
    if not cli:
        profile = read_tool_profile(project)
        cli = profile.get('sdk') or find_cli(project)
    if cli:
        cli = Path(cli).resolve()
        if not source_file(cli / 'package.json'):
            raise ValueError(f'找不到 CLI package.json: {cli}')
        if not engine and split_engine_selection(cli):
            if profile is None:
                profile = read_tool_profile(project)
            explicit = profile.get('engine') if same_sdk(profile, cli) else None
            node = os.getenv('COCOS_AGENT_NODE') or profile.get('node')
            engine = selected_engine(project, cli, node, explicit or os.getenv('COCOS_ENGINE_ROOT'))['path']
    engine = engine or os.getenv('COCOS_ENGINE_ROOT')
    if not engine:
        candidates = [project]
        if cli:
            candidates.append(cli / 'packages/engine')
        if declared:
            candidates.extend(list(declared.parents)[:4])
        engine = next((p for p in candidates if source_file(p / 'cc.config.json')), None)
    if engine:
        engine = Path(engine).resolve()
        if not (source_file(engine / 'package.json') or source_file(engine / 'cc.config.json')):
            raise ValueError(f'无效引擎目录: {engine}')
    if not (engine or cli or source_file(wrapper)):
        if not (info.get('creator') or info.get('pink')):
            raise ValueError('没有定位到实际引擎或声明。根据项目启动配置传 --engine 或 --cli，再执行 check。')
    return engine, cli, declared


def workspace_metadata_directory(name):
    return name.startswith('.') and name != '.github'


def walk_files(directory, skip=()):
    mode = source_mode(directory)
    if stat.S_ISREG(mode):
        yield directory
    elif stat.S_ISDIR(mode):
        def fail(error):
            raise error
        for parent, dirs, names in os.walk(directory, onerror=fail):
            dirs[:] = [d for d in dirs if d not in SKIP_DIRS and d not in skip
                       and not workspace_metadata_directory(d)]
            for name in names:
                if name != '.DS_Store' and not name.endswith(('.map', '.pyc')):
                    yield Path(parent) / name


def source_path(label, rel):
    first, separator, _ = rel.partition('/')
    if rel == 'AGENTS.md' or rel.startswith('docs/game-agent/') or (separator and workspace_metadata_directory(first)):
        return False
    if label == 'cli' and rel.startswith(('packages/engine/', 'static/game-agent/', 'my-project/', 'tools/release',
                                          '.publish/', 'workflow/release-')):
        return False
    if label == 'engine' and any(rel == part or rel.startswith(part + '/') for part in PLATFORM_ARTIFACTS):
        return False
    return not rel.endswith(('.log', '.zip', '.pyc'))


def capture(project, engine, cli, previous_cache, db):
    project_info = game_metadata(project)
    engine, cli, declared = discover(project, engine, cli, project_info)
    files, sources, cache = {}, {}, {}

    def record(label, path, key, algorithm='sha1', fingerprints=None):
        output = files if fingerprints is None else fingerprints
        cache_key = str(path) if fingerprints is None else hashlib.sha256(os.fsencode(path)).hexdigest()
        try:
            info = path.stat()
        except FileNotFoundError:
            if not path.is_symlink():
                output.pop(key, None)
                return
            info = path.lstat()
        link = path.is_symlink()
        if not stat.S_ISREG(info.st_mode) and not link:
            return
        marker = [info.st_mtime_ns, info.st_ctime_ns, info.st_size, algorithm,
                  path.lstat().st_mtime_ns if link else 0]
        old = previous_cache.get(cache_key)
        if old and marker == old[0]:
            # A sandbox may change read access without changing the file's metadata.
            if stat.S_ISREG(info.st_mode) and not os.access(path, os.R_OK):
                with path.open('rb') as stream:
                    stream.read(1)
            digest = old[1]
        else:
            h = hashlib.new(algorithm)
            data = None
            if not stat.S_ISREG(info.st_mode):
                data = os.fsencode(os.readlink(path))
            elif fingerprints is None and info.st_size <= 8_000_000 and path.suffix in TEXT_SUFFIXES:
                data = path.read_bytes()
            h.update(f'blob {len(data) if data is not None else info.st_size}\0'.encode())
            if data is not None:
                h.update(data)
            else:
                with path.open('rb') as stream:
                    for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                        h.update(chunk)
            digest = h.hexdigest()
            # Preserve compact text evidence for incremental comparison of overwritten package
            # declarations and local edits, even when no historical Git blob exists.
            if fingerprints is None and data is not None and b'\0' not in data[:1024]:
                if not db.execute('SELECT 1 FROM blobs WHERE id=?', (digest,)).fetchone():
                    db.execute('INSERT INTO blobs VALUES (?,?)', (digest, zlib.compress(data, 1)))
        cache[cache_key] = old if old and marker == old[0] else [marker, digest]
        output[key] = digest
        sources[label]['mtime'] = max(sources[label].get('mtime', 0), info.st_mtime)

    def root_files(label, root, artifacts):
        manifest = root / 'package.json'
        version = json.loads(manifest.read_text()).get('version', '') if source_file(manifest) else ''
        source = sources[label] = {'root': str(root), 'version': version}
        head = None
        if shutil.which('git') and source_mode(root / '.git'):
            head = git(root, 'show', '-s', '--format=%H%n%cI', 'HEAD', optional=True)
        alg = 'sha1'
        if head:
            source['commit'], source['commit_date'] = head.decode().splitlines()
            alg = 'sha256' if len(source['commit']) == 64 else 'sha1'
            for item in git(root, 'ls-files', '--stage', '-z').split(b'\0'):
                if item:
                    metadata, name = item.split(b'\t', 1)
                    mode, oid, stage = metadata.split()
                    rel = os.fsdecode(name)
                    if source_path(label, rel) and stage == b'0':
                        files[label + '/' + rel] = oid.decode()
            loose = git(root, 'ls-files', '-z', '-m', '-d', '-o', '--exclude-standard')
            for name in set(loose.split(b'\0')) - {b''}:
                rel = os.fsdecode(name)
                if source_path(label, rel):
                    record(label, root / rel, label + '/' + rel, alg)
        else:
            for path in walk_files(root, skip=('bin', 'dist', 'temp', 'my-project', '.cache', 'external')):
                rel = path.relative_to(root).as_posix()
                if source_path(label, rel):
                    record(label, path, label + '/' + rel, alg)
        for directory in artifacts:
            target = root / directory
            if directory == 'packages/platforms' and source_dir(target):
                # Platform plugins may be independent, ignored Git checkouts.
                for plugin in target.iterdir():
                    if source_dir(plugin):
                        for path in walk_files(plugin, skip=('docs', 'tests', 'test')):
                            record(label, path, label + '/' + path.relative_to(root).as_posix(), alg)
            else:
                for path in walk_files(target):
                    record(label, path, label + '/' + path.relative_to(root).as_posix(), alg)
        files[label + '/@origin'] = str(root)

    if engine:
        # A Git blob ID or an unchanged stat cache can survive a sandbox policy change.
        config = engine / 'cc.config.json'
        if source_file(config):
            with config.open('rb') as stream:
                stream.read(1)
        root_files('engine', engine, ENGINE_ARTIFACTS)
        adaptation = {}
        for directory in PLATFORM_ARTIFACTS:
            for path in walk_files(engine / directory):
                record('engine', path, path.relative_to(engine).as_posix(), fingerprints=adaptation)
        if adaptation:
            payload = json.dumps(adaptation, sort_keys=True).encode()
            files[PLATFORM_FINGERPRINT] = hashlib.sha256(payload).hexdigest()
    if cli:
        root_files('cli', cli, CLI_ARTIFACTS)
    if project_info or source_dir(project / 'settings'):
        sources['project'] = {'root': str(project)}
        if project_info:
            versions = {k: project_info[k].get('version', '') for k in ('creator', 'pink', 'cocos', 'cli')
                        if isinstance(project_info.get(k), dict)}
            sources['project']['declared_versions'] = versions
            files['project/@versions'] = json.dumps(versions, sort_keys=True)
        configs = sorted(entry / 'packages/engine.json' for entry in children(project / 'settings'))
        configs.append(project / 'settings/cocos.config.json')
        for path in configs:
            if not source_file(path):
                continue
            config = json.loads(path.read_text(encoding='utf-8-sig'))
            engine_options = config.get('engine', {}) if path.name == 'cocos.config.json' else config.get('modules', {})
            selected = {k: v for k, v in engine_options.items() if k != 'designResolution'}
            data = json.dumps(selected, ensure_ascii=False, sort_keys=True, indent=2).encode()
            digest = hashlib.sha256(data).hexdigest()
            key = 'project/' + path.relative_to(project).as_posix() + '#modules'
            files[key] = digest
            if not db.execute('SELECT 1 FROM blobs WHERE id=?', (digest,)).fetchone():
                db.execute('INSERT INTO blobs VALUES (?,?)', (digest, zlib.compress(data)))
            source = sources['project']
            source['mtime'] = max(source.get('mtime', 0), path.stat().st_mtime)
        for extension in sorted(children(project / 'extensions')):
            manifest = extension / 'package.json'
            if 'profiler' in extension.name and source_file(manifest):
                record('project', manifest, 'project/' + manifest.relative_to(project).as_posix())
    wrapper_dir = project / 'temp/declarations'
    if source_dir(wrapper_dir):
        sources['declarations'] = {'root': str(wrapper_dir)}
        if declared:
            sources['declarations']['cc_target'] = str(declared)
            sources['declarations']['target_exists'] = source_file(declared)
            if engine:
                sources['declarations']['inside_engine'] = engine in declared.parents
            files['declarations/@origin'] = str(declared)
        queue = list(walk_files(wrapper_dir))
        visited = set()
        while queue:
            path = queue.pop().resolve()
            if path in visited:
                continue
            visited.add(path)
            if path == declared:
                key = 'declarations/@cc.d.ts'
            elif wrapper_dir in path.parents:
                key = 'declarations/' + path.relative_to(wrapper_dir).as_posix()
            else:
                key = 'declarations/@refs/' + path.as_posix()
            record('declarations', path, key)
            if not source_file(path) or not path.name.endswith('.d.ts'):
                continue
            stamp = cache[str(path)]
            if len(stamp) == 2:
                pattern = r'''^\s*///\s*<reference\s+path=["']([^"']+\.d\.ts)["']'''
                stamp.append(re.findall(pattern, path.read_text(encoding='utf-8-sig', errors='replace'), re.M))
            queue.extend(path.parent / ref for ref in stamp[2])
    for source in sources.values():
        if 'mtime' in source:
            source['artifact_date'] = utc(source.pop('mtime'))
    return files, sources, cache


TEXT_SUFFIXES = {'.ts', '.js', '.json', '.effect', '.chunk', '.glsl', '.cpp', '.h',
                 '.mm', '.m', '.c', '.hpp', '.yaml', '.yml', '.metal', '.wgsl'}
