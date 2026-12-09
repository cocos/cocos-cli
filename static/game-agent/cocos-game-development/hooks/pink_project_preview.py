"""Run the accepted project client, returning the original evidence and one relevant reference."""
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time

from pink_command_preview import EXIT, compact, execute_receipt


SKILL = Path(__file__).resolve().parents[1]
PIN = '.cocos-agent/preview-client.sha256'
CLIENT = 'bench-preview.py'
MATERIAL_INSTANCES = '多个 Renderer 共用 Effect 时的独立属性'

# Match the observed failure before secondary failures; return one small section to read.
REFERENCES = (
    (r'\blocalSetLayout\b', 'effect.md', '网格材质的 Pass 就绪与回退'),
    (r'texSubImage2D|copyTexImagesToTexture|packToDynamicAtlas', 'effect.md', '从 RGBA 像素数组创建 SpriteFrame'),
    (r'\bEFX2205\b|(?:UBO|uniform block).{0,60}implicit padding', 'effect.md', 'EFX2205 与 uniform block 的对齐'),
    (r'EFX\d+|shader.*(?:compil|error)|\.effect\b.*(?:error|include)', 'effect.md', '离线运行 CLI 的 Effect 编译器'),
    (r'spine|sp\.Skeleton|TrackEntry|setTrackEventListener', 'spine.md', '时间线事件、抢断和重开'),
    (r'(?:(?:material|renderer|uniform).{0,45}(?:bleed|leak|串色|isolation)|shared.material.{0,30}instance)', 'effect.md', MATERIAL_INSTANCES),
    (r'(?:(?:independent|distinct|separate).{0,32}materials?\b|(?:独立|分开).{0,12}材质实例)', 'effect.md', MATERIAL_INSTANCES),
    (r'(?:effect|shader|custom.material|custom-effect|自定义材质|着色器).{0,80}(?:draw|绘制|加载|property|uniform)|illegal property name', 'effect.md', '接入游戏并验收'),
    (r'UITransform|Widget|\bHUD\b|(?:label|文本|计数|提示|按钮).{0,50}(?:不可见|遮挡|offscreen|clipp|occlu)|(?:offscreen|clipp|occlu).{0,40}(?:label|text|button)', 'gameplay.md', '扩展成多关卡游戏'),
    (r'dynamic.mesh|MeshRenderer|SubMesh|vertex buffer|index buffer|顶点|索引网格', 'render-engine.md', '运行时更新网格'),
    (r'\b(?:addRenderPass|addComputePass|RenderingModule|PipelineBuilder)\b|\brender graph\b', 'render-engine.md', '项目自定义管线'),
    (r'\bgfx\.(?:Device|Buffer|Texture|CommandBuffer)\b|\bGFX (?:backend|后端)', 'render-engine.md', '定制引擎与 GFX 后端'),
    (r'__id__|missing (?:script|component)|missing class|脚本挂载|组件丢失', 'cli.md', '把游戏脚本绑定到真实场景对象'),
    (r'\b(?:KeyCode|EventKeyboard|Collider|RigidBody|touch|keydown)\b|碰撞|按键|输入事件', 'gameplay.md', '从一个回合开始'),
)
NEXT_STEPS = {
    MATERIAL_INSTANCES:
        '定位游戏里设置该属性的代码。若多个 Renderer 共用同一 Material，且改色使用 getSharedMaterial(slot) 的返回值，'
        '只在各 Renderer 绑定后改取 getMaterialInstance(slot) 再写属性。保留玩法，重跑原步骤；实例接口有疑问时再查参考。',
    'EFX2205 与 uniform block 的对齐':
        '查看报错中的 Effect 和成员，调整 UBO 成员的顺序或类型，去掉隐式填充。复验实际绑定的 Effect 和 Pass。',
    '时间线事件、抢断和重开':
        '若事件已到而状态没变，先核对回调过滤条件。Web/WASM 的 TrackEntry 包装对象可能不同，'
        '可用本次播放序号作废旧动作，并按 track、动画和事件名过滤。实际验证命中、抢断、重开。',
}


def spine_event_failure(project, text):
    # A generic collision contact or an AnimationClip callback alone is ambiguous.
    if not (re.search(r'\banimation\b|动画', text, re.I)
            and re.search(r'\b(?:events?|callbacks?|listeners?)\b|帧事件|事件回调', text, re.I)):
        return False
    for atlas in (project / 'assets').rglob('*.atlas'):
        for extension in ('.json.meta', '.skel.meta'):
            meta = atlas.with_suffix(extension)
            if meta.is_symlink() or not meta.is_file():
                continue
            try:
                if meta.stat().st_size <= 65536 and json.loads(meta.read_bytes()).get('importer') == 'spine-data':
                    return True
            except (OSError,ValueError,AttributeError):
                continue
    return False


def guidance(project, diagnostic):
    first, _, failed_checks = diagnostic.partition('\nFailed checks')
    found = next(((name, section) for pattern, name, section in REFERENCES if re.search(pattern, first, re.I)), None)
    if (found is None and re.search(r'\buniforms?\b', first, re.I)
            and re.search(r'\b(?:independent|distinct|separate)[\w -]{0,32}materials?\b', failed_checks, re.I)):
        found = ('effect.md', MATERIAL_INSTANCES)
    if found is None and spine_event_failure(project, first):
        found = ('spine.md', '时间线事件、抢断和重开')
    if found is None:
        return {'next_step': '先查当前项目的首个失败点及其直接调用者。修复已确认的问题后重跑原步骤。'}
    filename, heading = found
    step = NEXT_STEPS.get(heading)
    result = {'next_step': step} if step else {}
    path = SKILL / 'references' / filename
    relative = path.relative_to(project) if project in path.parents else path
    # Resolve line numbers against the installed copy, including locally maintained text.
    try:
        lines = path.read_text(encoding='utf-8').splitlines()
    except OSError:
        return result
    result['engine_topic'] = path.stem
    start = next((i for i, line in enumerate(lines, 1) if line.startswith('#') and line.lstrip('#').strip() == heading), None)
    if start is None:
        result['knowledge'] = str(relative)
        return result
    end = next((i for i in range(start, len(lines)) if re.match(r'^#{1,3} ', lines[i])), len(lines))
    result['knowledge'] = f'{relative}:{start}-{min(end, start + 24)}（{heading}）'
    return result


def unverified(message):
    return {'status': 'UNVERIFIED', 'exit_code': 2, 'diagnostic': message}


def record(project, trigger, receipt):
    state = project / 'temp' / 'cocos-project-previews.sqlite3'
    if state.parent.is_symlink():
        return
    for path in [state, *(Path(str(state) + tail) for tail in ('-wal', '-shm', '-journal'))]:
        if path.is_symlink() or (path.exists() and (not path.is_file() or path.stat().st_nlink != 1)):
            return
    state.parent.mkdir(exist_ok=True)
    db = sqlite3.connect(state, timeout=3)
    try:
        with db:
            db.execute('CREATE TABLE IF NOT EXISTS previews (id INTEGER PRIMARY KEY, at REAL, trigger TEXT, '
                       'status TEXT, source TEXT, stage TEXT, attempt TEXT, reused INTEGER, knowledge TEXT, diagnostic TEXT)')
            fields = ('status', 'source', 'stage', 'attempt', 'reused', 'knowledge', 'diagnostic')
            values = [receipt.get(field) for field in fields]
            db.execute('INSERT INTO previews VALUES (NULL,?,?,?,?,?,?,?,?,?)', (time.time(), trigger, *values))
            db.execute('DELETE FROM previews WHERE id <= (SELECT MAX(id)-100 FROM previews)')
    finally:
        db.close()


def play(project, timeout=480, trigger='author'):
    if trigger == 'stop':
        # Stop already checks the fingerprint before and after the long-running client.
        receipt = project_receipt(project, timeout)
    else:
        from pink_delivery_stop import gate_result
        try:
            before = gate_result(project, 'fingerprint')
            receipt = project_receipt(project, timeout)
            if before != gate_result(project, 'fingerprint'):
                receipt = unverified('试玩期间游戏源码发生变化，请验证最新版本。')
        except (ValueError, OSError, subprocess.TimeoutExpired) as error:
            receipt = unverified(compact(str(error)))
    try:
        record(project, trigger, receipt)
    except (OSError, sqlite3.Error):
        pass  # The host receipt is authoritative even when optional local history is unavailable.
    return receipt


def project_receipt(project, timeout):
    pin, client = project / PIN, project / CLIENT
    if any(p.is_symlink() for p in (pin.parent, pin, client)) or not pin.is_file() or not client.is_file():
        return unverified('请核对工程已登记的试玩客户端和摘要。')
    try:
        expected = pin.read_text(encoding='ascii').strip()
        if not re.fullmatch('[a-f0-9]{64}', expected):
            return unverified('请核对工程已登记的试玩客户端摘要。')
        argv = [sys.executable, '-B', str(Path(__file__).resolve()), '--approved-client', expected]
        receipt = execute_receipt(project, argv, timeout)
        if receipt['status'] == 'PASS':
            if receipt.get('stage') != 'browser' or not re.fullmatch('[a-f0-9]{64}', str(receipt.get('source', ''))):
                return unverified('通过回执缺少当前游戏的浏览器验收阶段或完整源码摘要。')
        if receipt['status'] == 'FAIL':
            hint = guidance(project, receipt['diagnostic'])
            receipt.pop('engine_topic', None)
            if 'engine_topic' in hint:
                receipt['engine_topic'] = hint['engine_topic']
            for key, value in hint.items():
                receipt.setdefault(key, value)
        return receipt
    except (OSError, UnicodeError) as error:
        return unverified(compact(str(error)))


def invoke_approved(expected):
    # Execute exactly the bytes whose identity was bound at project setup, even across a rename.
    client = Path.cwd() / CLIENT
    data = client.read_bytes() if not client.is_symlink() and client.is_file() else b''
    if not data or hashlib.sha256(data).hexdigest() != expected:
        print(json.dumps(unverified('试玩客户端与接入时的版本不同，请核对后重新登记。'), ensure_ascii=False))
        sys.exit(2)
    sys.argv = [str(client)]
    sys.path[0] = str(client.parent)
    exec(compile(data, str(client), 'exec'), {'__name__': '__main__', '__file__': str(client), '__package__': None})


if __name__ == '__main__' and len(sys.argv) == 3 and sys.argv[1] == '--approved-client':
    invoke_approved(sys.argv[2])
elif __name__ == '__main__':
    result = play(Path.cwd().resolve())
    print(json.dumps(result, ensure_ascii=False))
    sys.exit(EXIT[result['status']])
