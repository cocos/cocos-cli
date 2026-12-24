# Worker 与多线程

在当前项目确认选用的 Engine SDK、构建目标和运行宿主。游戏用 Cocos Worker 做路径搜索、网格数据预处理、解码或其他可分批的 CPU 计算时，只把数字、普通对象、数组与缓冲区交给 Worker。在主线程接收结果、核对当前场景或对象版本，再更新节点、组件、网格、材质和 UI。场景切换或任务作废时丢弃旧结果，退出时释放池。渲染、物理和音频遵循各自接口的资源所有权。需要调整原生引擎线程时，另按目标平台核对实际线程模型。

## 开工时核对功能、模式和能力

```sh
cocos tools engine-update task worker-multithreading
cocos tools capabilities worker-pool --project . --kind feature --exact
cocos tools capabilities WorkerPool.run --project . --kind api --exact --limit 3
```

以本项目引擎裁剪和实际产物为准。当前引擎的 `worker` 和 `worker-pool` 是各自的可选功能，默认关闭。`worker` 提供 `createWorker`、`getWorkerCapabilities`、`checkWorkerScript`，启用 `worker-pool` 才有 `WorkerPool`，并按功能依赖包含 `worker`。完整 SDK 的声明可能两者都有。

| 需求 | 公开入口 |
| --- | --- |
| 管理长期消息通道 | `createWorker(path)`，自行管理 `postMessage`、`onMessage`、`onError`、`terminate` 和降级 |
| 打包脚本供 Web 或小游戏运行 | `new WorkerPool(path, { maxWorkers, timeout, fallback })`，用 `run(args, transfer?)` 派发纯数据，脚本按池协议回复 |
| 对支持函数 Worker 的宿主运行短计算 | `new WorkerPool(fn, options)`，函数自包含，避免外部闭包、`cc` 和 DOM。该模式缺少函数 Worker 能力时会在主线程执行原函数 |

`getWorkerCapabilities()` 的 `available`、`parallel`、`supportsFunctionWorker`、`supportsTransfer` 是能力线索。脚本模式另查 `checkWorkerScript(path)` 的 `ready` 和 `reason`。输出能力信息后要派发真实任务并检查结果。`pool.backend` 报告 `worker`、`sync` 或 `none`，`pool.concurrency` 给出池选定的并发上限，按它分块。支持并行与核心数探测的宿主可从 `getOptimalWorkerCount()` 选起始并发，再按实测调整。后端为 `worker` 且并发上限是 1 时，仍可卸载主线程计算，同一时刻只有一个任务执行。

## 脚本模式、打包和恢复

用物理 JS 文件，比如 `workers/task.js`。脚本接收 `{ id, args }`，成功回复 `{ id, ok: true, value }`，计算错误回复 `{ id, ok: false, error }`。Web 入口从 `self.onmessage` 的 `event.data` 取消息，微信入口使用 `worker.onMessage`，分别通过相应的 `postMessage` 回复同一个 ID。

```js
const host = typeof worker === 'undefined' ? self : worker;

function handleMessage({ id, args }) {
    try {
        const value = args[0].reduce((total, item) => total + item, 0);
        host.postMessage({ id, ok: true, value });
    } catch (error) {
        host.postMessage({ id, ok: false, error: String(error) });
    }
}

if (typeof host.onMessage === 'function') host.onMessage(handleMessage);
else host.onmessage = event => handleMessage(event.data);
```

```ts
import { checkWorkerScript, getWorkerCapabilities, WorkerPool } from 'cc';

export async function probeWorker(): Promise<void> {
    const script = 'workers/task.js';
    const compute = (values: number[]): number => values.reduce((sum, value) => sum + value, 0);
    const pool = new WorkerPool(script, { maxWorkers: 2, timeout: 3000, fallback: compute });
    try {
        console.info(getWorkerCapabilities(), checkWorkerScript(script));
        const result = await pool.run<number>([[1, 2, 3]]);
        if (result !== 6) throw new Error('Unexpected worker result');
        console.info({ result, backend: pool.backend, concurrency: pool.concurrency });
    } finally {
        pool.terminate();
    }
}
```

- **Web**。让项目模板或构建钩子把文件复制到产物，例如使用实际平台模板内的 `workers/task.js`。从预览页查看浏览器请求的实际脚本 URL、HTTP 响应和内容，检查 CSP 与同源要求。入口在子目录部署时也要实测相对路径。资源导入成功只证明资源存在。
- **小游戏**。使用预打包的相对 `.js` 路径，在目标清单声明 Worker 目录。微信的产物 `game.json` 可配置 `"workers": "workers"`。合并项目模板清单并保留原字段，检查最终目录、脚本非空和同目录下的 Worker 依赖，再在开发者工具和目标真机执行同一任务。脚本属于分包时先加载分包。其他平台按实际插件与宿主清单验证。平台是否可并发以能力和实测为准。
- **回退与生命周期**。脚本模式应提供结果等价、可重试的 `fallback`，并按实测最慢任务设置超时。脚本加载或通信故障可能触发同步回退，任务自行返回 `ok: false` 时会报告计算错误。已转移所有权的缓冲区无法直接用于重算，按需保留副本或重建输入。`recheck()` 用于宿主条件变化后重新选后端，实际离开场景时调用 `terminate()`。控制在途任务量，避免每帧提交速度超过消费速度。

## 验收与增量学习

1. 在当前构建产物跑同一份输入的 Worker 和主线程版本，核对结果与场景实际读回。真机记录宿主、设备、构建版本、脚本路径、后端和并发。
2. 在隔离测试产物验证缺脚本或无能力的环境、未响应超时、退出重进和旧结果作废。用了 transfer 时补测所有权转移后的失败恢复。
3. 要证明性能收益时，在同设备、同场景、同工作量下比较预热后的主线程帧耗时 P50/P95、完整任务往返耗时和积压。Worker 启动、消息复制或 transfer、主线程应用结果都计入，单独记录冷启动。一次可正确返回结果不能说明帧率提升。
4. 增量学习用已有 `engine` 主题。核对计划列出的公开实现与导出，例如 `cocos/misc/worker-pool.ts`、`exports/worker.ts`、`exports/worker-pool.ts` 与 `cc.config.json`。在学习基线确认后记录已验证经验，用 `--path` 关联实际来源清单中的条目，例如 `--area engine --path engine/cocos/misc/worker-pool.ts`。字段、脚本路径或目标宿主变化时只复验受影响的契约和实测结果。
