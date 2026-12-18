# CLI 内置服务器实施说明

更新日期：2026-12-07。适用仓库：`cocos-cli` 及独立仓库 `packages/platforms/cocos-pal-wechat`。

## 1. 最终方案

复用 `src/server/server.ts` 的 `serverService`。PinK 已有服务器主机地址设置，宿主可使用电脑的局域网 IP 初始化现有服务；构建直接使用该服务实际运行的 URL，不再启动独立资源监听。

此前方案中的 `build-resource-server.ts`、第二个端口、独立网卡选择及资源服务 SDK 配置接口已移除。本文替代此前独立资源服务器方案。

主机地址和端口由 PinK/宿主管理。构建开关只控制本次任务是否采用已有服务作为资源服务器，不负责启动、重新绑定或停止共享服务器。

## 2. 参数契约

```json
{
  "platform": "wechatgame",
  "buildPath": "project://build",
  "outputName": "wechatgame",
  "useBuiltinServer": true,
  "server": "https://原有手动服务器地址/"
}
```

- `useBuiltinServer` 位于顶层，公开类型为可选 boolean，公共配置默认 false。
- API Schema 接受 boolean；公共选项校验兼容历史字符串 `"true"` / `"false"`，不使用 `!!value` 转换。
- 开启时不校验未使用的手动 server；生成地址后重新执行 server 校验。
- 关闭时使用原手动地址及原校验逻辑。
- `BuildTask` 克隆任务配置，仅覆盖本次任务对象；不将生成地址覆盖回用户配置。
- 不自动开启 `mainBundleIsRemote`，不更改 Bundle 的远程属性。

## 3. 构建调用流程

```text
PinK/宿主使用服务器主机地址和端口初始化 serverService
  → 创建构建任务、校验配置
  → BuildTask.initOptions()
      → 检查 useBuiltinServer
      → 检查输出目录为 <project>/build/<outputName>
      → 检查现有 serverService.isRunning
      → 确保输出目录存在（包括仅 Bundle 构建）
      → registerBuildPath(platform, outputName, rawPath)
      → share/utils.ts:getServerUrl(rawPath)
      → 校验最终 URL，写入本次 options.server
  → 平台 onAfterInit
  → Bundle 初始化与构建
  → settings.assets.server = options.server || ''
```

预览入口不执行该资源服务器注入。没有运行中宿主服务的一次性构建会明确报错，不生成无法持续访问的地址。失败或取消单个任务不停止共享服务。

## 4. 公共地址函数

位置：`src/core/builder/share/utils.ts`，函数：`getServerUrl(dest)`。

职责：

1. 使用已有 `Utils.Path.resolveToRaw()` 解析输出路径并检查目录存在。
2. 按需导入 `serverService`，检查正在监听。
3. 读取 `serverService.url`，保留其实际协议、主机和端口。
4. 拒绝非 HTTP(S) 地址及 `0.0.0.0` / `::` 通配监听地址，提示在 PinK 中填写可访问的主机地址。
5. 查询 `getBuildUrlPath(rawPath)`；没有注册时抛错。
6. 对路径段编码，生成以 `/` 结尾、不包含 `index.html` 的资源根 URL。

例如 PinK 将服务启动为 `http://192.168.1.10:9527`，构建输出名为 `wechatgame`，则结果为：

```text
http://192.168.1.10:9527/build/wechatgame/wechatgame/
```

本机调试可使用 `127.0.0.1`；手机调试需要在 PinK 中将服务主机地址设为电脑的局域网 IP，并让服务实际以该地址启动。修改 IP/端口后需重新构建，已有产物中的 URL 不会自动更新。

## 5. 路由、跨域与生命周期

复用 `build.middleware.ts` 的目录映射和文件读取逻辑。注册/查询直接使用调用方传入的路径，不调用 `resolve()`，不转换大小写；调用方负责传入一致的绝对路径。覆盖注册清理旧反向映射。文件读取时仍保留 `resolve(root, file)` 和真实路径检查，拦截路径穿越和越界 junction/symlink。

现有全局请求校验会拦截 `https://servicewechat.com` 等非本机 Origin。为支持资源下载，`server.ts:init()` 在全局 Origin 校验前挂载精确的构建资源 GET/HEAD 路由：

- 保留 `isAllowedHostHeader()` 校验。
- 仅该资源读取路由返回 `Access-Control-Allow-Origin: *`。
- 请求由资源处理器完成，未注册目录/不存在或越界文件返回 404，不继续落入控制路由。
- POST 等非读取请求，以及控制 API、MCP 和 Socket 的校验保持原逻辑。
- 本实现覆盖普通 GET/HEAD 下载；携带非简单请求头而触发的跨域预检没有新增豁免。

构建不会新增监听器，也不会重复启动服务。宿主调用 `ServerService.stop()` 时清理构建目录映射；端口选择和冲突重试沿用现有服务实现。

## 6. 微信插件

`hooks.ts:buildProjectConfig()` 在合并原始模板后，调用 `project-config.ts:applyBuiltinServerIgnore()`。

当 `useBuiltinServer === true` 且 server 是有效 HTTP(S) 地址时：

- 保留 `packOptions` 的其他属性及用户忽略项。
- 合并并去重 `{ "type": "folder", "value": "remote" }`。
- 不删除磁盘上的 remote，服务需要读取这些文件。

每次从原始模板生成配置。关闭开关后不再添加自动忽略项，用户模板中显式配置的 remote 忽略项继续保留。

## 7. 文件与验证

| 内容 | 文件 |
| --- | --- |
| 公共类型、API 字段 | `src/core/builder/@types/public/options.ts`、`src/api/builder/schema.ts` |
| 参数校验 | `src/core/builder/share/common-options-validator.ts` |
| 公共资源根 URL | `src/core/builder/share/utils.ts` |
| 任务内注入 | `src/core/builder/worker/builder/index.ts` |
| 目录映射和文件读取 | `src/core/builder/build.middleware.ts` |
| 复用现有监听、资源路由及关闭清理 | `src/server/server.ts` |
| 微信忽略项 | `packages/platforms/cocos-pal-wechat/src/hooks.ts`、`src/project-config.ts` |

本次调整的自动化验证：

- CLI TypeScript 编译。
- Jest 四个测试文件：公共选项校验、BuildTask 初始化/阶段回归、公共 URL、现有 ServerService 实际 HTTP 请求，共 47 项通过。
- HTTP 测试覆盖 GET/HEAD、微信 Origin 下载、恶意 Host 拦截、控制接口仍受 Origin 限制、目录越界、端口冲突和停止时映射清理。Socket/日志等外围服务在测试中使用桩，HTTP 监听和资源读取使用真实实现。
- 公开类型按 `generate:dts:ci` 生成并更新对应声明快照。
- 微信忽略项逻辑沿用上次实现，本次未改变其行为。

尚未进行真实微信项目的远程 Bundle 构建及手机访问验证。PinK 的地址设置由现有宿主提供，本次没有修改 PinK 仓库；表单禁用手填地址、实际 URL 展示等 UI 联动需另行核对。

## 8. 与 Editor 对齐的平台开关

在 web-mobile、web-desktop、windows 的 `src/config.ts` 中补充 `commonOptions.useBuiltinServer.hidden = false`，显示开关并沿用公共默认值 false。

Android、Google Play、华为 AGC（继承 Android）、iOS、macOS、OHOS、微信、抖音、华为快游戏、小米、OPPO、vivo、荣耀、咪咕和 Facebook Instant Games 已具备对应配置，无需重复添加。淘宝与 Editor 一致保持隐藏，HarmonyOS Next 也保持 Editor 的现有配置。

Web 平台 hook 已与 Editor 一致，为 server 补齐末尾 `/`；不在平台 hook 中重复启动服务器或生成资源根地址。
