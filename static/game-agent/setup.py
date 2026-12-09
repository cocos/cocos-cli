#!/usr/bin/env python3
"""Install the Cocos project Agent and PinK playtest integration from one distribution."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import sys
import subprocess
import stat

import install as base


def load_python(path):
    spec = importlib.util.spec_from_file_location('cocos_game_agent_' + path.stem, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def load_web_file(name):
    return load_python(base.HERE / 'web-playtest' / (name + '.py'))


engines = load_python(base.HERE / base.PACKAGE / 'scripts/engine_selection.py')


# Tokenize comments and JSON strings separately, so a comment or a nested key
# cannot be mistaken for an explicit workspace decision. Preserve original bytes.
JSONC_TOKEN = re.compile(r'"(?:\\.|[^"\\])*"|//[^\r\n]*|/\*[\s\S]*?\*/|[{}\[\],:]|[^"/{}\[\],:\s]+|[^\s]')


def workspace_setting(project):
    path = base.checked_path(project, '.vscode/settings.json')
    current = base.file_hash(path)
    if current is None:
        return path, b'{\n  "chat.useHooks": true\n}\n', current
    source = path.read_bytes().decode('utf-8-sig')
    tokens = [m for m in JSONC_TOKEN.finditer(source) if not m[0].startswith(('//','/*'))]
    clean = ' '.join(t[0] for i,t in enumerate(tokens) if not (
        t[0] == ',' and i+1 < len(tokens) and tokens[i+1][0] in ('}',']')))
    try:
        settings = json.loads(clean)
    except ValueError as exc:
        raise ValueError(f'请保留并核对已有工作区设置 {path}：{exc}') from exc
    if not isinstance(settings,dict):
        raise ValueError(f'工作区设置需要 JSON 对象：{path}')
    if 'chat.useHooks' in settings:
        if settings['chat.useHooks'] is not True:
            print('保留项目显式的 chat.useHooks 设置。要启用 PinK 自动检查，请由维护者在受信任工作区打开此项。')
        return path,None,current
    delimiter = ',' if settings else ''
    newline = '\r\n' if '\r\n' in source else '\n'
    index = tokens[0].end()
    addition = newline+'  "chat.useHooks": true'+delimiter+newline
    data = (source[:index]+addition+source[index:]).encode('utf-8')
    if path.read_bytes().startswith(b'\xef\xbb\xbf'):
        data = b'\xef\xbb\xbf'+data
    return path,data,current


def progress_hook(project, pink_docs):
    hooks = base.checked_path(project, '.github/hooks')
    target = base.checked_path(project, '.github/hooks/cocos-game-progress.json')
    entry = (base.DOCS_PATH if pink_docs else base.SKILL_PATH)+'/hooks/pink_progress_guard.py'
    action = dict(type='command',command='python3 -B '+entry,windows='py -3 -B '+entry,cwd='.',timeout=5)
    config = {'hooks':{event:[action] for event in ('UserPromptSubmit','PreToolUse','PostToolUse')}}
    data = (json.dumps(config,indent=2)+'\n').encode()
    for path in sorted(hooks.glob('*.json')):
        if path.is_file() and not path.is_symlink() and b'pink_progress_guard.py' in path.read_bytes():
            return
    if target.exists():
        print(f'保留已有 {target}，请核对重复读取保护的接入。')
    else:
        base.write_file(target,data,0o644,None)


def detect_sdk(project, fallback, saved=None):
    if saved is None:
        saved = engines.read_tool_profile(project)
    environment = os.environ.get('COCOS_AGENT_SDK') or os.environ.get('COCOS_CLI_ROOT')
    if environment:
        return Path(environment), 'environment'
    pinned_sdk = saved.get('sdk')
    if pinned_sdk and saved.get('sdkSource','explicit') == 'explicit':
        return Path(pinned_sdk), 'explicit'
    local = project/'node_modules/cocos-cli'
    if (local/'dist/cli.js').is_file() and engines.split_engine_selection(local):
        return local, 'project'
    split = next(((Path(candidate), source) for candidate, source in ((fallback, 'cli'), (pinned_sdk, 'previous'))
                  if candidate and engines.split_engine_selection(candidate)), None)
    if split:
        project_config = engines.project_engine_config(project)
        if not isinstance(project_config, dict) or 'path' in project_config:
            return split
    wrapper = project / 'temp/declarations/cc.d.ts'
    if wrapper.is_file():
        with wrapper.open(encoding='utf-8-sig',errors='replace') as stream:
            link = re.search(r'<reference\s+path=["\']([^"\']*cc\.d\.ts)["\']',stream.read(16384))
        if link:
            declaration = (wrapper.parent/link[1]).resolve()
            if declaration.is_file():
                for parent in declaration.parents:
                    if parent.name == 'engine' and parent.parent.name == 'packages':
                        sdk = parent.parent.parent
                        if (sdk/'dist/cli.js').is_file() and (parent/'package.json').is_file():
                            return sdk, 'declaration'
    if (local/'dist/cli.js').is_file() and (local/'packages/engine/package.json').is_file():
        return local,'project'
    if fallback:
        return fallback,'cli'
    if saved.get('sdk'):
        return Path(saved['sdk']), 'previous'
    return engines.find_cli(project), 'discovered'


def tool_overrides(args):
    chosen = {}
    if args.sdk:
        sdk = args.sdk.resolve()
        if not (sdk/'dist/cli.js').is_file():
            raise ValueError('--sdk 需要含 dist/cli.js 的实际 CLI 安装目录。')
        chosen['sdk'] = str(sdk)
    for name in ('node','chrome'):
        value = getattr(args,name)
        if value:
            found = shutil.which(value)
            if not found:
                raise ValueError(f'找不到 --{name} 的程序：{value}')
            chosen[name] = str(Path(found).resolve())
    if args.playwright:
        path = Path(args.playwright)
        if (path.is_absolute() or path.parent != Path('.')) and not path.exists():
            raise ValueError(f'找不到 --playwright 的模块：{path}')
        chosen['playwright'] = str(path.resolve()) if path.exists() else args.playwright
    return chosen


def prepare_browser(project, chosen):
    tools = load_web_file('portable_tools')
    profile = engines.tool_profile(project)
    saved = engines.read_tool_profile(project)
    bindings = {**saved, **chosen}
    node = bindings.get('node') or shutil.which('node')
    if not node:
        raise ValueError('--with-browser 需要 Node.js，请用 --node 指定。')
    roots = [project]
    if bindings.get('sdk'):
        roots.append(bindings['sdk'])
    version = '1.62.1'
    shared = profile.parents[1] / 'browsers' / ('playwright-' + version)
    explicit = chosen.get('playwright') or os.environ.get('PLAYWRIGHT_MODULE')
    module = tools.resolve_playwright(node,explicit or bindings.get('playwright','playwright'),roots)
    if explicit and not module:
        raise ValueError(f'找不到指定的 Playwright：{explicit}')
    env = {**os.environ,'PATH':str(Path(node).parent)+os.pathsep+os.environ.get('PATH','')}
    if not module:
        module = tools.resolve_playwright(node,'playwright',[shared])
    if not module:
        npm = shutil.which('npm',path=env['PATH'])
        if not npm:
            raise ValueError('准备 Playwright 需要 npm。')
        shared.mkdir(parents=True,exist_ok=True)
        subprocess.run([npm,'install','--prefix',str(shared),'--no-save','--no-package-lock','--ignore-scripts',
                        '--no-audit','--no-fund','playwright@'+version],env=env,check=True)
        module = tools.resolve_playwright(node,'playwright',[shared])
        if not module:
            raise ValueError('npm 安装结束后未找到 Playwright。')
    chrome = chosen.get('chrome') or os.environ.get('CHROME_BIN') or bindings.get('chrome')
    if not chrome:
        lookup = subprocess.run([node,'-p','require(process.argv[1]).chromium.executablePath()','--',module],
                                check=True,text=True,capture_output=True,env=env)
        executable = Path(lookup.stdout.strip())
        installed = [executable]
        if sys.platform == 'darwin':
            installed.append(Path('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'))
        elif os.name == 'nt':
            installed.extend(Path(folder)/'Google/Chrome/Application/chrome.exe' for key in
                             ('PROGRAMFILES','PROGRAMFILES(X86)','LOCALAPPDATA') if (folder := os.environ.get(key)))
        for name in ('chromium','chromium-browser','google-chrome'):
            binary = shutil.which(name)
            if binary:
                installed.append(Path(binary))
        found = next((path for path in installed if path.is_file() and os.access(path,os.X_OK)),None)
        if not found:
            manifest = subprocess.run([node,'-p',
                "require.resolve('playwright/package.json',{paths:[require('path').dirname(process.argv[1])]})",
                '--',module],check=True,text=True,capture_output=True,env=env)
            meta = Path(manifest.stdout.strip())
            cli = meta.parent / json.loads(meta.read_bytes())['bin']['playwright']
            subprocess.run([node,str(cli),'install','--no-shell','chromium'],env=env,check=True)
            found = executable
        chrome = str(found)
    if not shutil.which(chrome):
        raise ValueError(f'Chromium 未就绪：{chrome}')
    chosen.update(node=node,playwright=module,chrome=chrome)

def save_profile(project, chosen):
    profile = engines.tool_profile(project)
    old = base.file_hash(profile)
    saved = json.loads(profile.read_bytes()) if old else {}
    if 'node' not in chosen and 'node' not in saved:
        found = shutil.which('node')
        if found:
            chosen['node'] = str(Path(found).resolve())
    if not chosen:
        return
    updated = (json.dumps({**saved, **chosen},ensure_ascii=False,indent=2)+'\n').encode()
    if old != base.digest(updated):
        base.write_file(profile,updated,0o600,old)


def setup(args):
    project = args.project.resolve()
    base.validate_project(project)
    # Existing discoverable skills keep their paths. Unmanaged copies of the repo
    # guide (including setup.py itself) can coexist with a project-local skill.
    docs = base.checked_path(project,base.DOCS_PATH)
    skill = base.checked_path(project,base.SKILL_PATH)
    pink_docs = not (skill.exists() or (docs.is_dir() and not (docs/base.RECEIPT).is_file()))
    path,data,old = workspace_setting(project)
    saved = engines.read_tool_profile(project)
    requested_tools = any((args.sdk, args.engine, args.node, args.playwright, args.chrome, args.with_browser))
    origin = 'explicit'
    if not args.sdk:
        args.sdk, origin = detect_sdk(project, args.default_sdk, saved)
    chosen = tool_overrides(args)
    if args.engine and not args.sdk:
        raise ValueError('--engine 需要已登记的 CLI，或同时传 --sdk。')
    explicit_engine = None
    if args.sdk:
        chosen['sdkSource'] = origin
        if args.engine:
            explicit_engine = str(args.engine.resolve())
            chosen['engine'] = explicit_engine
        elif engines.same_sdk(saved, args.sdk):
            explicit_engine = saved.get('engine')
        elif saved.get('engine'):
            chosen['engine'] = None
        node = os.environ.get('COCOS_AGENT_NODE') or chosen.get('node') or saved.get('node')
        inferred_override = os.environ.get('COCOS_ENGINE_ROOT') if engines.split_engine_selection(args.sdk) else None
        engines.selected_engine(project, args.sdk, node, explicit_engine or inferred_override)
    client = base.checked_path(project,'bench-preview.py')
    pin = base.checked_path(project,'.cocos-agent/preview-client.sha256')
    managed = base.checked_path(project,'.cocos-agent/web-install.json')
    request_hook = base.checked_path(project,'.cocos-agent/web-request.py')
    pending = base.checked_path(project,'.cocos-agent/web-install.pending.json')
    existing = client.is_file() and not managed.is_file() and not pending.is_file()
    if existing and not args.use_project_preview and not pin.is_file():
        raise ValueError('已保留现有 bench-preview.py。确认这是本工程的可信试玩命令后，加 --use-project-preview 重新执行。')
    if existing and pin.is_file() and pin.read_text().strip() != base.file_hash(client):
        raise ValueError('已保留本地修改的 bench-preview.py，请维护者核对原登记与本地差异。')
    if args.use_project_preview and not client.is_file():
        raise ValueError('--use-project-preview 需要项目已有 bench-preview.py。')
    if args.with_browser:
        prepare_browser(project,chosen)
    if existing:
        base.install(project,args.upgrade,pink_docs)
        base.project_entry(project,pink_docs)
        base.pink_startup_hook(project,pink_docs)
        if request_hook.is_file() and pin.is_file():
            base.pink_feedback(project,pink_docs)
            print('沿用本工程已登记的 Web 试玩客户端。')
        else:
            base.pink_playtest(project,pink_docs)
    else:
        load_web_file('install').install_client(project,upgrade=args.upgrade,pink_docs=pink_docs)
    if not existing or requested_tools:
        save_profile(project,chosen)
    if existing and requested_tools:
        print(f'工具配置已登记到 {engines.tool_profile(project)}。现有 bench-preview.py 需自行读取这些配置。')
    progress_hook(project,pink_docs)
    if data is not None:
        mode = stat.S_IMODE(path.stat().st_mode) if old else 0o644
        base.write_file(path,data,mode,old)
    if args.sdk:
        check = base.HERE / base.PACKAGE / 'scripts/engine_update.py'
        command = [sys.executable, '-B', str(check), '--project', str(project), '--cli', str(args.sdk.resolve())]
        if existing and explicit_engine:
            command.extend(['--engine', explicit_engine])
        result = subprocess.run([*command, 'check'])
        if result.returncode:
            raise ValueError('项目文件已安装，SDK 版本检查未完成。请核对 --sdk 后重试。')
    print(f'Cocos 游戏开发 Agent 已安装到 {project}')
    if not existing:
        print('本地试玩宿主：从游戏根运行 python3 -I -B bench-preview.py --serve。')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('project',type=Path,nargs='?',default=Path.cwd())
    parser.add_argument('--sdk',type=Path)
    parser.add_argument('--default-sdk',type=Path,help=argparse.SUPPRESS)
    parser.add_argument('--engine',type=Path,help='显式选择独立 Engine SDK')
    parser.add_argument('--node')
    parser.add_argument('--playwright')
    parser.add_argument('--chrome')
    parser.add_argument('--with-browser',action='store_true',help='复用已有浏览器工具，或用 npm 准备 Playwright 和 Chromium')
    parser.add_argument('--upgrade',action='store_true')
    parser.add_argument('--use-project-preview',action='store_true')
    try:
        setup(parser.parse_args())
    except (OSError,ValueError,subprocess.SubprocessError) as error:
        parser.exit(1,f'{error}\n')
