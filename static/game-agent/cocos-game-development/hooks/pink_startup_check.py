"""Opt-in UserPromptSubmit hook. Run the installed project's check once per submission."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys


TASKS = {
    'spine-animation': r'(?<![a-z0-9_])spine(?![a-z0-9_])|sp\.skeleton',
    'custom-pipeline': (r'自定义(?:渲染)?管线|后处理(?:链|Pass|管线)|\bcustom\s+(?:render(?:ing)?\s+)?pipeline\b'
                        r'|(?<![a-z0-9_])(?:setCustomPipeline|CUSTOM_PIPELINE_NAME)(?![a-z0-9_])'),
    'gfx-backend': (r'GFX\s*(?:后端|backend\b)|图形后端|(?<![a-z0-9_])gfx\.(?:Device|CommandBuffer)(?![a-z0-9_])'
                    r'|(?:WebGPU|WebGL2?|Metal|Vulkan)\s*(?:后端|设备|\bbackend\b|\bdevice\b)'),
    'profiler-capture': (r'(?<![a-z0-9_])profiler(?![a-z0-9_])|\.(?:cprof|cctrace)(?![a-z0-9_])'
                         r'|性能录制|性能剖析|(?:分析|诊断|定位).{0,8}(?:掉帧|卡顿|帧耗时)'),
    'mini-game-platform': (
        r'(?:微信|字节(?:跳动)?|抖音|支付宝|淘宝|OPPO|vivo|荣耀|华为|小米)\s*(?:小游戏|快游戏)'
        r'|小游戏\s*(?:平台|构建|分包|宿主|适配|真机|SDK)'
        r'|(?<![a-z0-9_-])(?:wechatgame(?:-playable)?|[a-z0-9-]+-mini-game|huawei-quick-game|fb-instant-games|openpaas)(?![a-z0-9_-])'
    ),
    'ui-buttons': r'按钮|button layout',
    'keyboard-grid': r'键盘棋盘|方向键.{0,8}(?:棋盘|网格)|keyboard grid',
    'first-playable-3d': r'首个\s*3d\s*回合|首个可玩\s*3d|first playable 3d|3d\s*(?:[\u3400-\u9fff]{0,12}(?:游戏|关卡|闯关)|game\b)',
    'effect-material': (r'\.effect(?![a-z0-9_])|(?:用|拿|写|移植|编译)\s*(?:cocos\s*)?effect.{0,18}(?:shader|着色器|材质)'
                        r'|自定义材质|custom\s+(?:cocos\s+)?(?:effect|shader)'),
    'dynamic-mesh': r'动态网格|动态\s*mesh|dynamic mesh|createdynamicmesh|(?:更新|修改|改变).{0,6}顶点(?:位置|高度|坐标)|update\s+(?:mesh\s+)?vertices',
}


def routes(prompt):
    names = re.findall(r'(?<!\S)--task(?:\s+|=)([\w-]+)', prompt)
    if names:
        return list(dict.fromkeys(names)) if all(name in TASKS for name in names) else []
    return [name for name, pattern in TASKS.items() if re.search(pattern, prompt, re.I)]


def message(text):
    return {'hookSpecificOutput': {'hookEventName': 'UserPromptSubmit', 'additionalContext': text}}


def handle(event, project):
    if not isinstance(event, dict) or event.get('hook_event_name') != 'UserPromptSubmit':
        return {}
    if not (project / 'assets').is_dir() or not (project / 'package.json').is_file():
        return {}
    if event.get('cwd') and Path(event['cwd']).resolve() != project:
        return {}
    skill = Path(__file__).resolve().parents[1]
    script = skill / 'scripts/engine_update.py'
    unavailable = 'Cocos 启动检查未完成。请从当前工程根手动运行已安装的 engine_update.py check。'
    if not script.is_file():
        return message(unavailable)
    prompt = event.get('prompt', '')
    topics = routes(prompt) if isinstance(prompt, str) else []
    task = topics[0] if topics else None
    args = [sys.executable, '-B', str(script), 'check', '--dates']
    if task:
        args.extend(['--task', task])
    try:
        result = subprocess.run(args, cwd=project, env={**os.environ, 'PYTHONIOENCODING': 'utf-8'},
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, text=True, encoding='utf-8', timeout=40, check=False)
    except (OSError, UnicodeError, subprocess.TimeoutExpired):
        return message(unavailable)
    rows = result.stdout.splitlines()
    status = next((s for s in rows if re.match(r'^(?:CURRENT|DEFERRED|FIRST|UPDATE|LEARNING) [0-9a-f]{12,64}\b',s)),None)
    if rows and rows[0].startswith('SOURCES_LIMITED '):
        status = rows[0]
    if result.returncode or not status:
        return message(unavailable)
    parts = ['项目已执行 Cocos 开工检查，可复用本轮结果。', status[:150]]
    ready = status.startswith(('CURRENT ', 'DEFERRED '))
    if ready:
        parts.append('本版检查已结束，直接处理当前需求；已有挂载可就地修改。')
    elif status.startswith('SOURCES_LIMITED '):
        parts.extend(s for s in rows if s.startswith(('PROJECT_SOURCES ', 'SDK_BIND ')))
    elif status.startswith(('FIRST ', 'UPDATE ')):
        parts.append('向开发者提示本版可选本地学习、同步后学习或暂缓（references/updates.md）。本轮任务可查当前工程和 SDK；登记、学习或同步另等选择。')
        parts.extend(s[:100] for s in rows if s.startswith('SOURCE_DATE '))
    else:
        parts.append('按 references/updates.md 处理当前学习状态。')
    notices = ('REMOTE ', 'UPSTREAM_UNAVAILABLE ', 'SOURCES_LIMITED ', 'DECLARATION_SOURCE_DIFFERS ')
    parts.extend(row[:100] for row in rows if row != status and row.startswith(notices))
    if any(row.startswith('REMOTE ') for row in rows):
        parts.append('另有上游变化，按 references/upstream.md 提示开发者；当前任务可沿用本地 SDK。')
    if task and 'TASK ' + task in rows:
        parts.append('TASK ' + task)
        parts.extend(s[:165] for s in rows if s.startswith('USE '))
        hint = next((s for s in rows if s.startswith('SCENE ')), None)
        if hint:
            parts.append(hint)
        api = [s.split()[1] for s in rows if s.startswith('API ')]
        if task == 'ui-buttons':
            api = [s for s in api if s.endswith(('.View.setDesignResolutionSize', '.ResolutionPolicy.SHOW_ALL'))]
        if api:
            parts.append('当前声明 ' + '、'.join(api[:4]))
        parts.extend(s[:165] for s in rows if s.startswith('VERIFY '))
        if not hint:
            example = next((Path(s.removeprefix('EXAMPLE ')) for s in rows if s.startswith('EXAMPLE ')), None)
            if example and example.is_relative_to(skill):
                parts.append('按需示例 ' + example.relative_to(project).as_posix())
        missing = [s.split()[-1] for s in rows if s.startswith('API_UNRESOLVED ')]
        if missing:
            parts.append('用到时核对未解析的 ' + '、'.join(missing))
        if len(topics) > 1:
            parts.append('做到对应功能时用 engine_update.py task 查询 ' + '、'.join(topics[1:]) + '。')
    preview = project / 'bench-preview.py'
    if not status.startswith('LEARNING ') and (task or isinstance(prompt, str) and 'bench-preview.py' in prompt) and preview.is_file() and not preview.is_symlink():
        if (project / '.cocos-agent/preview-client.sha256').is_file():
            runner = skill / 'hooks/pink_project_preview.py'
            if project in runner.parents:
                runner = runner.relative_to(project)
            parts.append(f'工程试玩入口 python3 {runner}，按回执查阅当前失败对应的知识。')
        else:
            parts.append('玩法可操作后直接运行 python3 bench-preview.py，按回执的首个失败修复；交付时附通过回执。')
    return message('\n'.join(parts))


if __name__ == '__main__':
    raw = sys.stdin.buffer.read(1024 * 1024 + 1)
    try:
        event = json.loads(raw) if len(raw) <= 1024 * 1024 else None
        response = handle(event, Path.cwd().resolve())
    except (OSError, ValueError, TypeError):
        response = {}
    print(json.dumps(response))
