"""Print the API, example and player checks for one Cocos task."""
from pathlib import Path

TASKS = {
    'spine-animation': (
        ('sp.Skeleton', 'sp.SkeletonData', 'sp.Skeleton.setAnimation', 'sp.Skeleton.setTrackEventListener',
         'sp.Skeleton.setEventListener'),
        'references/spine.md',
        '用实际 SDK 导入骨骼、atlas 和纹理；按需读 Spine 指引，核对运行模式、真实时间线事件和中断的动作身份。',
        '实测播放到事件、事件前打断、重开再播放，核对真实骨骼姿态、可见反馈和每次事件的次数。',
    ),
    'ui-buttons': (
        ('View.setDesignResolutionSize', 'ResolutionPolicy.SHOW_ALL', 'UITransform', 'Button', 'Canvas', 'Component.onLoad'),
        'examples/CanvasButton2D.ts',
        '就地编辑已有启动组件，先确认它实际挂载的节点。挂在场景根时取得已有子 Canvas。先 new Node，再设置 layer、挂到 Canvas、设置 UITransform 尺寸并注册 Button.EventType.CLICK。',
        '玩法代码有改动后再预览。同版本失败先定位第一个错误。实际点击按钮并确认反馈，检查目标比例和更宽窗口。',
    ),
    'keyboard-grid': (
        ('Input.EventType', 'KeyCode', 'EventKeyboard'),
        'examples/KeyboardMovement2D.ts',
        '用 KeyCode 的 ARROW_UP、ARROW_DOWN、ARROW_LEFT、ARROW_RIGHT。用 KEY_DOWN 处理单步，KEY_UP 释放，忽略长按重复。先判合法性再移动和计步。',
        '实按方向键验证单次移动、长按、撞墙不计步、胜利后不再移动、R 重开。',
    ),
    'first-playable-3d': (
        ('Camera', 'MeshRenderer', 'Material', 'utils.MeshUtils.createMesh'),
        'references/first-playable-3d.md',
        '复用启动场景、相机和已有入口。先在 assets/ 实现一个可控对象和可见反馈。需要创建组件时再读示例的挂载步骤。',
        '构建当前启动场景，检查出画、按住移动、松键停止、触发反馈和重开。若有胜负或超时，分别走完。',
    ),
    'effect-material': (
        ('Material.setProperty', 'UIRenderer.customMaterial', 'Renderer.setSharedMaterial', 'Renderer.getMaterialInstance'),
        'references/effect.md',
        '从实际 SDK 的 Sprite、Unlit 或 Surface 模板改写 assets/ 下的 .effect，先用 check-effect.cjs 编译。通过材质引用或实际加载保留构建依赖。',
        '检查目标 Renderer 已绑定对应 Effect 和非空 Pass。实际触发属性变化，比较同一对象的前后像素并检查邻近对象。',
    ),
    'dynamic-mesh': (
        ('utils.MeshUtils.createDynamicMesh', 'Mesh.updateSubMesh', 'MeshRenderer.onGeometryChanged'),
        'references/render-engine.md',
        '按最大容量建一次动态 Mesh。形变时更新同一 Mesh 的顶点，保留初始索引位宽与属性流顺序。局部包围盒变化后更新 Renderer 边界。按需读「运行时更新网格」。',
        '预览里实际触发形变，核对同一 Mesh 的位置和索引读回、前后画面以及需要穿过网格时的路线。',
    ),
    'custom-pipeline': (
        ('rendering.setCustomPipeline', 'rendering.PipelineBuilder'),
        'references/render-engine.md',
        '先确认目标包实际选用的 builder。按需读「项目自定义管线」，从同版内置 Pass 或后处理模板出发。替换 builder 时核对注册脚本和 CUSTOM_PIPELINE_NAME。',
        '在目标后端记录实际执行的 builder 与 Pass，实测效果开关、相机或窗口尺寸变化、退出再进，并检查中间资源。',
    ),
    'gfx-backend': (
        ('gfx.Device.gfxAPI', 'gfx.Device.hasFeature', 'gfx.Device.getFormatFeatures'),
        'references/render-engine.md',
        '按需读「定制引擎与 GFX 后端」。启动后确认 gfxAPI，核对所需 feature 与格式能力，从目标后端的最小绘制或 Dispatch 定位。',
        '在实际目标后端提交一次可观察的绘制或 Dispatch，核对结果和资源释放。公共行为变更还需验证其他受影响后端或降级路径。',
    ),
    'profiler-capture': (
        ('Profiler.showStats', 'Profiler.hideStats'),
        'references/profiler.md',
        '先用实际引擎的 profiler 复现性能问题。需要节点、Draw 或 GPU 归因时，再按实际宿主选择可用的录制和查询方式。',
        '固定设备、后端、分辨率、场景和输入，采集预热后的同条件样本。对象归因保留帧、Pass 或 Draw 与对象的关联证据。',
    ),
    'mini-game-platform': (
        ('sys.hasFeature', 'sys.getSafeAreaRect'),
        'references/platform-api.md',
        '先用 capabilities.py <目标> --project . --kind platform 查实际 CLI 插件的平台注册名与入口，再核对 builder 默认配置和项目模板。',
        '用目标配置构建，检查入口、分包和 manifest，并在目标宿主验证首屏与受影响操作。分别记录包内、开发者工具和真机结果。',
    ),
}


def show_task(project, task, *, engine=None, project_only=False):
    from capabilities import query_api

    symbols, example, usage, verification = TASKS[task]
    evidence = query_api(project, symbols, engine=engine, project_only=project_only)
    print('TASK', task)
    print('USE', usage)
    if task in ('ui-buttons', 'keyboard-grid', 'first-playable-3d'):
        from scene_hint import scene_hint
        hint = scene_hint(project)
        if hint:
            print('SCENE', hint)
    for symbol in symbols:
        rows = evidence['results'].get(symbol, [])
        if rows:
            row = rows[0]
            print('API', row['name'], f"{row['path']}:{row['line']}", row['detail'][:160])
        else:
            print('API_UNRESOLVED', symbol)
    if not any(evidence['results'].values()):
        hint = ' / '.join(evidence['warnings'][:2]) or '用实际 SDK 初始化游戏声明，再查询对应 API。'
        print('API_SOURCE', hint)
    print('EXAMPLE', Path(__file__).resolve().parents[1] / example)
    script_check = Path(__file__).resolve().with_name('check-script.cjs')
    print('PREFLIGHT', f'首次构建前用 node "{script_check}" "<实际 cocos-cli 根>" 核对本轮修改的 .ts 路径。',
          '新入口保存后重开回读，复用入口则确认生命周期会启动新玩法。')
    print('VERIFY', verification)
