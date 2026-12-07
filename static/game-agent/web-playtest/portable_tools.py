"""Embedded in portable Web clients. Machine-specific tool paths are kept outside the project."""
import os
from pathlib import Path
import shutil
import subprocess


def locate_tools(project):
    saved = read_tool_profile(project)
    sdk = os.environ.get('COCOS_AGENT_SDK') or os.environ.get('COCOS_CLI_ROOT') or saved.get('sdk') or find_cli(project)
    if not sdk or not (Path(sdk)/'dist/cli.js').is_file():
        raise ValueError('找不到本工程可构建 Web 的 SDK。用 cocos agent install --sdk <实际SDK> 登记，或设置 COCOS_AGENT_SDK。')
    node = shutil.which(os.environ.get('COCOS_AGENT_NODE') or saved.get('node') or 'node')
    if not node:
        raise ValueError('找不到 Node，请在本机安装 Node 或用 --node 指定。')
    module = os.environ.get('PLAYWRIGHT_MODULE') or saved.get('playwright') or 'playwright'
    resolved = resolve_playwright(node, module, [project, sdk])
    if not resolved:
        raise ValueError('找不到 Playwright，请运行 cocos agent install --with-browser 或用 --playwright 指定已有模块。')
    chrome = os.environ.get('CHROME_BIN') or saved.get('chrome') or ''
    if chrome and not shutil.which(chrome):
        raise ValueError('找不到已登记的 Chrome，请用 --chrome 指定浏览器。')
    tools = dict(sdk=str(Path(sdk).resolve()), node=node, playwright=resolved, chrome=chrome)
    if same_sdk(saved, sdk) and saved.get('engine'):
        tools['engine_override'] = saved['engine']
    return tools


def resolve_playwright(node, module, roots):
    result = subprocess.run([node, '-p', 'require.resolve(process.argv[1], {paths:process.argv.slice(2)})',
                             '--', module, *map(str,roots)], capture_output=True, text=True, timeout=15)
    return result.stdout.strip() if result.returncode == 0 else None
