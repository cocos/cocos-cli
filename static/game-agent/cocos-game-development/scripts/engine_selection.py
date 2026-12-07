"""Resolve the same local engine as the installed CLI without initializing a project."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys


def tool_profile(project):
    if sys.platform == 'darwin':
        config = Path.home() / 'Library/Application Support'
    elif os.name == 'nt':
        config = Path(os.environ.get('LOCALAPPDATA') or Path.home() / 'AppData/Local')
    else:
        config = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home() / '.config')
    identity = hashlib.sha256(os.fsencode(str(project.resolve()))).hexdigest()
    return config / 'cocos-game-agent' / 'projects' / (identity + '.json')


def read_tool_profile(project):
    profile = tool_profile(project)
    try:
        return json.loads(profile.read_text(encoding='utf-8'))
    except FileNotFoundError:
        return {}


def find_cli(project):
    executable = shutil.which('cocos')
    candidates = [project, project / 'node_modules/cocos-cli']
    if executable:
        shim = Path(executable).resolve()
        candidates.extend(list(shim.parents)[:3])
        candidates.append(shim.parent / 'node_modules/cocos-cli')
    return next((root for root in candidates if (root / 'dist/cli.js').is_file()
                 and (split_engine_selection(root) or (root / 'packages/engine').is_dir())), None)


def same_sdk(profile, cli):
    configured = profile.get('sdk')
    return bool(configured and Path(configured).resolve() == Path(cli).resolve())


def split_engine_selection(cli):
    return (Path(cli) / 'workflow/engine-path.js').is_file()


def project_engine_config(project):
    settings = project / 'settings/cocos.config.json'
    if not settings.exists():
        settings = project / 'cocos.config.json'
    config = json.loads(settings.read_text(encoding='utf-8-sig')) if settings.exists() else {}
    if not isinstance(config, dict):
        raise ValueError(f'项目配置需要 JSON 对象：{settings}')
    return config.get('engineSdk', {})


def selected_engine(project, cli, node=None, explicit=None):
    cli = Path(cli).resolve()
    if not split_engine_selection(cli):
        legacy = (cli / 'packages/engine').resolve()
        if not (legacy / 'package.json').is_file():
            raise ValueError(f'找不到 CLI 的引擎选择入口或旧版一体式 SDK：{cli}')
        if explicit and Path(explicit).resolve() != legacy:
            raise ValueError(f'旧版一体式 SDK 不支持独立引擎路径：{cli}')
        return {'path': str(legacy)}
    node = shutil.which(node or os.environ.get('COCOS_AGENT_NODE') or 'node')
    if not node:
        raise ValueError('定位本工程使用的引擎需要 Node，请用 --node 指定。')
    # Resolve relative project paths before copying into a temporary Web build directory.
    script = """
const fs = require('node:fs');
const [root, projectRoot, explicitPath] = process.argv.slice(1);
try {
  const { resolveEngineSelection } = require(require('node:path').join(root, 'workflow/engine-path.js'));
  const projectConfig = JSON.parse(fs.readFileSync(0, 'utf8'));
  console.log(JSON.stringify(resolveEngineSelection(root, { projectRoot, explicitPath, projectConfig })));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
"""
    command = [node, '-e', script, '--', str(cli), str(project)]
    if explicit:
        command.append(str((project / explicit).resolve()))
    result = subprocess.run(command, input=json.dumps(project_engine_config(project)),
                            encoding='utf-8', capture_output=True, timeout=15)
    if result.returncode:
        raise ValueError(result.stderr.strip()[:1500] or f'无法确定 CLI 引擎：{cli}')
    return json.loads(result.stdout)
