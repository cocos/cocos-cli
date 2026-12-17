# 宿主接入文本画布同步保护（`cocos-cli/host/lib/tscene/sync`）

本模块仅面向主动嵌入场景编辑器的宿主（如 PinK）。CLI、MCP、SDK 与 scene worker 均不导入该模块；未调用 `attach()` 的第三方工作流无新增参数或默认行为变化。

## 1. 宿主接入示例

```ts
import { createSceneSync, withExpectedCanvas } from 'cocos-cli/host/lib/tscene/sync';

const sync = createSceneSync(
    { editor: Scene, documents },
    { canvasUuid, keepProtectionOnDispose: true },
);
await sync.attach();

// 1) 常规同步点（外部编辑回合结束、Reject 完成、退出预览）
await sync.reconcile();

// 2) 只读消费（如截图）：返回前自动复核，过期结果丢弃
const shot = await sync.runSynced(() => captureViewport(), { mode: 'read' });
if (shot.ok) {
    show(shot.value);
}

// 3) 跨确认弹窗（如丢弃修改并关闭）：展示内容与 token 同步获取，提交绑定原 token
const shown = await sync.runSynced(() => describeUnsavedChanges(), { mode: 'read' });
if (!shown.ok || !shown.token) return refresh();
if (!(await confirmDiscardAndClose(shown.value))) return;

const closed = await sync.runSynced(
    ctx => Scene.close(withExpectedCanvas({ save: false }, ctx.canvas)),
    { mode: 'write', expectedToken: shown.token },
);
if (!closed.ok && !closed.ran) {
    // 回调未执行：重新展示并重新确认，禁止换新 token 重发旧意图
    return refresh();
}
if (!closed.ok) {
    // ran === true：回调已进入执行，不得自动重试写操作
    return reportUnknownOrFailed(closed);
}

// 4) 冲突解决弹窗：按钮直接调用 resolve(id, choice)
//    若返回 code === 'STALE_SNAPSHOT'，说明旧选择未执行，使用返回的最新冲突快照刷新界面
const resolved = await sync.resolve(conflict.id, choice);
if (resolved.code === 'STALE_SNAPSHOT') {
    refreshConflictDialog(resolved);
}

// 5) 长耗时操作拆分为队列外计算 + 绑定原 token 提交
const input = await sync.runSynced(() => snapshotJobInput(), { mode: 'read' });
if (!input.ok || !input.token) return refresh();
const computed = await runLongJobOutsideQueue(input.value);
const applied = await sync.runSynced(
    ctx => applyJobResult(computed, ctx.canvas),
    { mode: 'write', expectedToken: input.token },
);
if (!applied.ok) {
    return applied.ran ? reportUnknownOrFailed(applied) : refresh();
}
```

保存后关闭（先保存再丢弃关闭）应在 `save('close', { token: true })` 返回有效 `token` 且 `dirty === false` 时才继续提交关闭。保存期间画布被替换（重开、换 worker）时不签发 token；保存期间的新编辑（含地形）会让 `dirty` 保持为 `true`。

## 2. 失败与副作用语义

| 返回结果 | 含义与副作用 | 宿主处理 |
| --- | --- | --- |
| `runSynced` 返回 `STALE_SNAPSHOT` 且 `ran: false` | 回调未执行，token 过期、已消费或未知 | 重新同步并重新确认，不可换新 token 重发 |
| `runSynced` 返回 `NOT_SYNCED` 且 `ran: false` | 同步未满足签发条件（可能已触发一次普通重载或冲突事件） | 按 `sync.status` 处理 |
| `runSynced` 返回 `STALE_RESULT` 且 `ran: true` | 读回调期间画布或磁盘发生变化，返回值已丢弃 | 可重新读取 |
| `runSynced` 返回 `STALE_SNAPSHOT` 且 `ran: true` | 写回调被 worker 提交点拒绝（该提交未生效） | 重新同步并重新确认 |
| `runSynced` 返回 `CALLBACK_FAILED` 且 `ran: true` | 回调抛出其他异常，副作用未知 | 禁止盲目重试写操作，先 `reconcile()` 核实 |
| `resolve` 返回带 `code: 'STALE_SNAPSHOT'` | 原冲突决定未执行，返回对象为最新评估结果 | 用最新状态刷新弹窗 |
| `runSynced` 的 Promise 被拒绝 | 端口或磁盘读取抛错；`options.mode` 不是 `'read'` / `'write'` 时以 `TypeError` 拒绝且不执行回调。写模式在回调前校验，拒绝即未执行；读模式可能已执行回调，结果不可用 | 先 `reconcile()` 核实，禁止自动重发写操作 |
| 带 `expectedCanvas` 的 `Editor.close` / `Editor.save` 抛出 `code: 'STALE_SNAPSHOT'` | 画布版本变化、目标不是当前画布或有编辑进行中，未关闭、未写根文件。消息含 `terrain assets may have been saved` 时地形资源可能已写盘 | 重新同步并重新确认 |
| 回调内 `Editor.reloadFromDisk` 返回 `ok: false` | 重载失败以返回值表示，`runSynced` 仍返回 `ok: true` | 检查回调返回值的 `ok` 与 `code` |
| `reloadFromDisk` 返回 `ok: true` 且 `editedDuringSwap: true` | 已切换至磁盘版本，但交换期间收到同步编辑，画布保持为脏 | 提示用户检查，勿视为干净 |

## 3. 使用禁忌与覆盖边界

- 禁止在 `runSynced` 回调内调用同一 `SceneSync` 实例的公开方法，经由另一实例的回调间接调用也算（同步或 `await` 之后均会立即以 `REENTRANT_SYNC` 拒绝）。
- 带 `previewId` 的属性预览在 `commit` 或 `cancel` 前使画布保持 `busy`，期间不签发 token、不自动重载。宿主须在交互结束时提交或取消；预览目标被删除时 `busy` 解除，撤销删除后仍可取消。
- 禁止跨回调缓存 `ctx.canvas`，或把 `ran: true` 的失败当作未执行重试。
- `expectedCanvas` 提交点比对仅覆盖 `Editor.reloadFromDisk`、`Editor.close` 与 `Editor.save`；其他节点/组件/Prefab 写方法仅保证回调进入时 token 有效，其写入会递增画布版本并使其他 token 失效。例外：`Component.executeMethod` 不递增版本；按节点路径的旧式属性预览递增版本但不计入 `busy`；地形只在经 Terrain 服务标脏时递增版本。
- 外部非协作进程写盘、多文件跨事务原子性、绕过 Undo 与标准服务方法的直接引擎对象修改不在进程内队列保护范围内。
