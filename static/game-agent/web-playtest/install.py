"""Install a reviewable project Web playtest backed by the maintainer's Cocos SDK."""
import argparse
import importlib.util
import json
from pathlib import Path
import shutil
import subprocess
import sys

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('game_agent_installer', HERE.parent/'install.py')
base = importlib.util.module_from_spec(spec)
spec.loader.exec_module(base)
ENGINE_SELECTION = HERE.parent / base.PACKAGE / 'scripts/engine_selection.py'


def enable(args):
    project, sdk = args.project.resolve(), args.sdk.resolve()
    if not (project/'assets').is_dir() or not (project/'package.json').is_file():
        raise ValueError('请选择已有游戏工程根目录')
    if not (sdk/'dist/cli.js').is_file():
        raise ValueError('所选 SDK 缺少 dist/cli.js')
    node = shutil.which(args.node)
    if not node:
        raise ValueError('找不到 Node，请用 --node 指定当前 SDK 所需的版本')
    engine_spec = importlib.util.spec_from_file_location('cocos_web_engine_selection', ENGINE_SELECTION)
    engines = importlib.util.module_from_spec(engine_spec)
    engine_spec.loader.exec_module(engines)
    explicit = str(args.engine.resolve()) if args.engine else None
    engines.selected_engine(project, sdk, node, explicit)
    pw = subprocess.run([node, '-p', 'require.resolve(process.argv[1], {paths:[process.cwd()]})',
                         '--', args.playwright], cwd=project, text=True, capture_output=True)
    if pw.returncode:
        raise ValueError('找不到 Playwright，请安装或用 --playwright 指定已有模块的绝对路径')
    chrome = ''
    if args.chrome:
        exe = shutil.which(str(args.chrome))
        if not exe:
            raise ValueError('找不到所选 Chrome 可执行文件')
        chrome = str(Path(exe).resolve())
    tools = dict(sdk=str(sdk), node=str(Path(node).resolve()), playwright=pw.stdout.strip(), chrome=chrome)
    if explicit:
        tools['engine_override'] = explicit
    install_client(project, tools)


def embedded_script(variable, filename):
    # Keep embedded source lines individually reviewable and ASCII-safe for system Python.
    lines = (HERE/filename).read_text(encoding='utf-8').splitlines(keepends=True)
    return variable+' = (\n'+'\n'.join('    '+ascii(line) for line in lines)+'\n)'


def install_client(project, tools=None, *, upgrade=False, pink_docs=True):
    portable = tools is None
    bindings = 'TOOLS = '+repr(tools)+'\n'+ENGINE_SELECTION.read_text(encoding='utf-8')
    if portable:
        bindings += '\n' + (HERE/'portable_tools.py').read_text(encoding='utf-8')
    client = (HERE/'client.py').read_text(encoding='utf-8').replace('# INSTALLER_BINDINGS',
        bindings+'\n'+embedded_script('BROWSER_SCRIPT','replay.cjs')+'\n'+embedded_script('HUD_SCRIPT','hud.cjs'))
    client = client.replace('# INSTALLER_SOURCE', (HERE/'web_source.py').read_text(encoding='utf-8'))
    entry = '.cocos-agent/web-request.py'
    stop = '.github/hooks/cocos-game-development-preview.json'
    pin = '.cocos-agent/preview-client.sha256'
    hook = {'hooks': {name: [{'type':'command', 'command':'python3 -B '+entry,
                              'windows':'py -3 -B '+entry, 'cwd':'.', 'timeout':timeout}]
                      for name, timeout in [('UserPromptSubmit',75), ('Stop',570)]}}
    generated = {'bench-preview.py':client.encode(), '.cocos-agent/web-playtest.md':(HERE/'plan.md').read_bytes(),
                 '.cocos-agent/web_source.py':(HERE/'web_source.py').read_bytes(),
                 entry:(HERE/'request_hook.py').read_bytes(), pin:(base.digest(client.encode())+'\n').encode(),
                 stop:(json.dumps(hook,indent=2)+'\n').encode()}
    if not pink_docs:
        for name in (entry, '.cocos-agent/web-playtest.md'):
            generated[name] = generated[name].replace(base.DOCS_PATH.encode(),base.SKILL_PATH.encode())
    hooks = base.checked_path(project, '.github/hooks')
    for existing in sorted(hooks.glob('*.json')):
        if existing != project/stop and (existing.is_symlink() or not existing.is_file() or
                any(ref in existing.read_bytes() for ref in (b'pink_delivery_stop.py', b'web-request.py'))):
            raise ValueError(f'请维护者核对 {existing} 并选择一套交付检查，已有文件保留。')
    receipt = base.checked_path(project, '.cocos-agent/web-install.json')
    old_receipt = base.file_hash(receipt) if portable else None
    previous = base.validate_hashes(json.loads(receipt.read_bytes())) if old_receipt else {}
    targets = []
    for name,data in generated.items():
        path = base.checked_path(project,name)
        current = base.file_hash(path)
        if current == base.digest(data):
            continue
        if current != previous.get(name):
            raise ValueError('保留开发者修改或删除的文件，请核对后重试：'+str(path))
        if current and not upgrade:
            raise ValueError('已有分发版本，请显式传 --upgrade：'+str(path))
        targets.append((path,data,current))
    base.install(project, upgrade, pink_docs)
    runner = project / (base.DOCS_PATH if pink_docs else base.SKILL_PATH) / 'hooks/pink_project_preview.py'
    if not runner.is_file():
        raise ValueError('请通过现有游戏 Agent 的按需升级流程更新试玩入口。')
    manifest = {name:base.digest(data) for name,data in generated.items()}
    updated = (json.dumps(manifest,sort_keys=True,indent=2)+'\n').encode()
    marker = base.checked_path(project,'.cocos-agent/web-install.pending.json')
    marker_hash = base.file_hash(marker)
    if portable and marker_hash and marker_hash != base.digest(updated):
        raise ValueError(f'上次 Web 安装尚未完成，请先使用原分发版本恢复。已保留 {marker}。')
    # A terminated first install may leave the client before its pin or receipt.
    # Record the operation before writing any generated project files.
    if portable and targets and not old_receipt and not marker_hash:
        base.write_file(marker,updated,0o644,None)
        marker_hash = base.digest(updated)
    created = []
    try:
        for path,data,old in targets:
            base.write_file(path,data,0o644,old)
            if old is None:
                created.append((path,data))
        if portable and base.digest(updated) != old_receipt:
            base.write_file(receipt,updated,0o644,old_receipt)
    except (OSError,ValueError):
        if not portable:
            for path,data in reversed(created):
                if not path.is_symlink() and path.is_file() and path.read_bytes() == data:
                    path.unlink()
        raise
    if portable and marker_hash and base.file_hash(marker) == marker_hash:
        marker.unlink(missing_ok=True)
    base.project_entry(project,pink_docs)
    base.pink_startup_hook(project,pink_docs)
    base.pink_feedback(project,pink_docs)
    print('已接入普通 Web 游戏试玩。')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('project',type=Path)
    parser.add_argument('--sdk',required=True,type=Path)
    parser.add_argument('--engine',type=Path)
    parser.add_argument('--node',default='node')
    parser.add_argument('--playwright',default='playwright')
    parser.add_argument('--chrome',type=Path)
    try:
        enable(parser.parse_args())
    except (ValueError, OSError, subprocess.SubprocessError) as exc:
        parser.exit(1,f'{exc}\n')
