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
| `resolve` 返回带 `code: 'STALE_SNAPSHOT'` | 确认快照已过期。若已保存根文件，后续重载可能尚未完成 | 用最新状态刷新弹窗 |
| `runSynced` 的 Promise 被拒绝 | 端口或磁盘读取抛错；`options.mode` 不是 `'read'` / `'write'` 时以 `TypeError` 拒绝且不执行回调。写模式在回调前校验，拒绝即未执行；读模式可能已执行回调，结果不可用 | 先 `reconcile()` 核实，禁止自动重发写操作 |
| 带 `expectedCanvas` 的 `Editor.close` / `Editor.save` 抛出 `code: 'STALE_SNAPSHOT'` | 画布版本变化、目标不是当前画布或有编辑进行中，未关闭、未写根文件。消息含 `terrain assets may have been saved` 时地形资源可能已写盘 | 重新同步并重新确认 |
| 回调内 `Editor.reloadFromDisk` 返回 `ok: false` | 重载失败以返回值表示，`runSynced` 仍返回 `ok: true` | 检查回调返回值的 `ok` 与 `code` |
| `reloadFromDisk` 返回 `ok: true` 且 `editedDuringSwap: true` | 已切换至磁盘版本，但交换期间收到同步编辑，画布保持为脏 | 提示用户检查，勿视为干净 |

## 3. 使用禁忌与覆盖边界

- 禁止在 `runSynced` 回调内调用同一 `SceneSync` 实例的公开方法，经由另一实例的回调间接调用也算（同步或 `await` 之后均会立即以 `REENTRANT_SYNC` 拒绝）。
- 带 `previewId` 的属性预览在 `commit` 或 `cancel` 前使画布保持 `busy`，期间不签发 token、不自动重载。宿主须在交互结束时提交或取消；预览目标被删除时 `busy` 解除，撤销删除后仍可取消。
- 禁止跨回调缓存 `ctx.canvas`，或把 `ran: true` 的失败当作未执行重试。
- `expectedCanvas` 提交点比对仅覆盖 `Editor.reloadFromDisk`、`Editor.close`、`Editor.save` 与 `Editor.saveAs`；其他节点/组件/Prefab 写方法仅保证回调进入时 token 有效，其写入会递增画布版本并使其他 token 失效。例外：`Component.executeMethod` 不递增版本；按节点路径的旧式属性预览递增版本但不计入 `busy`；地形只在经 Terrain 服务标脏时递增版本。
- 外部非协作进程写盘、多文件跨事务原子性、绕过 Undo 与标准服务方法的直接引擎对象修改不在进程内队列保护范围内。

## 4. 多画布路由与 worker 保护开关

每个打开的画布各建一个绑定 `canvasUuid` 的 `SceneSync`，按 UUID 路由宿主操作。worker 打开其他资产时，该实例按 `no_editor` 处理。关闭或替换画布时调用旧实例的 `dispose()`。

`implicitSaveCheckConflict` 对整个 scene worker 生效。共用 worker 时，所有实例都须传 `keepProtectionOnDispose: true`。宿主按 worker 维护引用计数，最后一个受保护画布退出后才调用 `Scene.setImplicitSaveCheckConflict(false)`。worker 重启后，已挂接实例的 `queryState()` 检测到开关关闭会重新开启保护。旧 worker 签发的 token 和冲突确认不能沿用。

## 5. 跨进程字段与依赖闭包

IPC 桥须原样传递下列字段，包括 `false`、`0` 和缺省值。漏传 `runtimeId` 或 `editRevision` 会使同步逻辑退回无版本守卫的旧协议。

| 方向 | 必须保留的内容 |
| --- | --- |
| 请求 | `expectedCanvas` 的 `runtimeId`、`uuid`、`generation`、`editRevision`，以及 `expectedDigest`、`discardDirty`、`checkConflict`、`save` 和目标标识 |
| 画布状态 | `runtimeId`、`uuid`、`path`、`generation`、`editRevision`、`busy`、`dirty`、`inPreview`、`implicitSaveCheckConflict`、`sourceDigest` 和 `dependencies[].{uuid,path,sourceDigest,missing}` |
| 重载结果 | `ok`、`code`、`reason`、`editedDuringSwap` |
| 异常 | `code` 或 `errorCode`（`STALE_SNAPSHOT`、`SAVE_CONFLICT`、`SAVE_AS_REOPEN_REFUSED`、`SAVE_AS_REOPEN_FAILED`）、`errorDetails`（纯 JSON 对象），以及原始消息和前缀 `Stale canvas snapshot: ` |

宿主自建的 WebView 或 `postMessage` 桥须显式拷贝 `code`、`errorCode` 和 `errorDetails`，因为 `structuredClone(Error)` 会丢失自定义属性。只有 `SAVE_AS_REOPEN_REFUSED` 表示 `sourceBound: true`。只转发 `code` 的旧桥也能据此决定保留 A 还是重开 B。

`dependencies` 须递归覆盖当前画布实际加载的所有嵌套 `.tprefab`，按稳定 UUID 和路径去重。根及依赖的 `sourceDigest` 均取加载时记录的 UTF-8 文本 SHA-256。查询时重读磁盘作为基线会漏报外部编辑。磁盘端口单独读取最新摘要，文件已删除时返回 `null`，其他读取错误向上传递。

`querySyncState()` 可在运行时返回 `dependencies[].missing?: boolean`。AssetDB 已无法解析某个文本预制体的 UUID 时，worker 标记 `missing: true`，保留最后已知路径或返回空串。宿主只用该路径或 UUID 展示冲突，按 `diskDigest: null` 处理，跳过该路径的摘要读取和草稿保存。即使同路径出现同内容的新资产，也不签发同步 token。

## 6. 异步文档与交接

`DocumentPort.get(path)` 可同步返回 `{ dirty, version }` 或 `null`，也可返回相应的 Promise。`handoff()` 依次读取去重后的根与依赖，按最初观测的版本调用 `save(path, expectedVersion)`。保存成功须返回新版本。只跟踪草稿的适配器可在保存后返回 `null`。文档保存后会复核整个闭包及画布身份。画布保存最多一次，成功后还要复核版本、干净状态、依赖与磁盘摘要。

`HandoffFailureReason` 已扩展。宿主的 `switch` 请覆盖全部分支或提供 `default`。

| reason | 触发条件 | 宿主处置 |
| --- | --- | --- |
| `busy` | 交接前或保存草稿后有编辑进行中 | 等待交互结束，重新发起交接 |
| `dual-dirty` | 画布和闭包内的文档同时有修改 | 展示 `paths`，让用户决定保留内容 |
| `doc-save-failed` | 文档端口拒绝按指定版本保存 | 定位失败路径并核实先前已保存的草稿 |
| `document-changed` | 复核时文档再次变脏或版本偏移 | 重新读取相关标签页，保留新草稿 |
| `canvas-changed` | 画布切换、版本守卫拒绝或保存后画布、依赖、磁盘状态发生变化 | 核实已写内容，重新同步并确认 |
| `save-refused` | 条件保存被拒绝，复查未形成可处理的冲突 | 检查拒绝原因与磁盘状态，暂停交接 |
| `conflict` | 本地画布和磁盘闭包均有改动 | 用返回的 `conflict` 展示解决选项 |
| `reconcile-failed` | 同步失败或端口抛出异常 | 记录错误并核实 worker 与文件状态 |

`handoff()` 在首次保存草稿前再次检查画布。同步结束后，它以最新画布为准，复核根文档、原有和新增的依赖文档以及磁盘闭包，并在复核前后比对画布状态。交接开始时未打开的文档，随后以干净状态打开，不算变化。磁盘版本不可加载时跳过摘要比对，旧协议未提供加载摘要的文件也跳过比对。

脏画布丢失源路径时返回 `save-refused`。运行时预览即使没有源路径，也会返回 `deferred_preview` 警告。重载期间发生编辑时，交接返回 `canvas-changed`，重载回滚失败时返回 `reconcile-failed`。直接调用 `reconcile()` 时，若 `LOAD_FAILED` 且 `rolledBack: false`，结果为 `failed`。若交换期间发生编辑且回滚成功，`stale_invalid` 结果带有 `dirty: true`。

成功时也要展示 `stale_invalid`（磁盘版本不可加载）或 `deferred_preview`（预览期间延后）的警告。禁止循环重试交接，尤其是写操作已进入回调（`ran: true`）或副作用不明时。

## 7. 跨目标另存为

`Editor.saveAs` 用 `expectedCanvas` 保护当前源画布，用 `expectedDigest` 保护目标文本文件。宿主在确认覆盖前读取目标摘要并原样传递，切勿传源摘要。worker 预检后，主进程在目标写锁内再次校验。JSON 目标不接受摘要，传摘要时也不能设置 `checkConflict: false`。

跨目标写入剥离源根摘要。默认保留源 UUID、加载摘要和 Undo 脏状态。严格模式下，源文件删除后普通 `save()` 仍报告 `missing`。要恢复已删除的源文件 A，请先选择已有目标 B，确认 B 的磁盘摘要，并在同一次生命周期操作中另存并切换。

```ts
await Editor.saveAs({ urlOrUUID: targetB, expectedDigest, expectedCanvas, reopen: true });
```

目标摘要预检通过后才保存地形。写入 B 后，切换前再次核对 A 的画布版本和 B 的写后摘要。校验通过则关闭 A（不回写），以干净状态打开 B。目标与当前 UUID 相同时按普通保存处理。

写入 B 后重开失败会抛出带 `code` 的错误。用 `readSaveAsReopenFailure(err)` 读取 `{ code, targetUuid, targetUrl, sourceUuid, sourceBound, causeCode }`。删除源后通过普通 `save()` 恢复时使用相同的错误码。两种情况都禁止重复写入 B。

- `SAVE_AS_REOPEN_REFUSED` 表示 A 仍打开，例如写入期间编辑了 A 或切换前改动了 B。B 已写入，不会回滚。保留 A，重新读取状态后请用户确认。
- `SAVE_AS_REOPEN_FAILED` 表示 A 已关闭，提示用户重新打开 B。

## 8. 解决冲突与丢弃关闭

确认弹窗绑定 `conflict.id`。`resolve(id, 'keep-local')` 按确认时的磁盘摘要写根文件，子预制体有变化时按保存后的画布版本重载。`resolve(id, 'take-disk')` 丢弃本地修改并重载。需要紧接着写入时可请求干净 token。

```ts
const result = await sync.resolve(conflict.id, choice, { token: true });
if (result.dirty !== false || !result.token) return refresh();
const next = await sync.runSynced(
    ctx => Scene.close(withExpectedCanvas({ save: false }, ctx.canvas)),
    { mode: 'write', expectedToken: result.token },
);
if (!next.ok) return next.ran ? reportUnknownOrFailed(next) : refresh();
```

交换期间出现编辑（`editedDuringSwap`）、画布仍脏或会话替换时不签发 token。磁盘文件损坏或已删除，且用户明确确认丢弃时，调用 `discardAndClose(conflict.id)`。该操作核对两次画布状态和完整闭包，只执行带版本守卫的关闭，不导入、不重载、不保存。成功后清除冲突和旧 token，并通知 `no_editor`。

根资产删除后，AssetDB 刷新会使 `path` 变为 `null`。脏画布仍然打开，`reconcile()` 和 `save()` 继续报告 `conflict`。如果快照已记录根文件缺失且画布与其余闭包未变，冲突 ID 保持不变，可据此调用 `discardAndClose`。如果用户确认时的快照仍显示文件存在，关闭会返回 `STALE_SNAPSHOT`，须重新确认。缺源时交接脏画布返回 `save-refused`，干净画布重载失败则返回 `reconcile-failed`。要保留本地修改，请按上节另存并切换。

失败保留原冲突。`STALE_SNAPSHOT` 要求重新 `reconcile()` 并刷新确认弹窗。`BUSY` 或 `PREVIEW` 时先结束交互或退出预览。`UNSUPPORTED` 时检查挂接状态、关闭端口及 worker 版本，禁止退回无守卫关闭。`CLOSE_FAILED` 时先核实实际关闭状态。
