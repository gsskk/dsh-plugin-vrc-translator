# 开发与维护

[返回插件说明](<../README.md>)

## 目录职责

```text
package.json          单包清单、Host/Client 入口、DSH 兼容范围、打包白名单
cordis.patch.yml      可安装 bundle 的插件声明
lib/                  可直接运行的 ESM Host 与浏览器模块
python/ocr/           可选 OCR 辅助进程、环境检查、共享采集／识别引擎
                      capture_probe.py / ocr_probe.py 同时提供手动调试 CLI
test/                 Node 回归测试
  python/             Python 回归测试，_paths.py 统一引导共享模块
scripts/              无额外依赖的结构与文档检查
tools/capture-probe/  手动预览启动器，不随插件打包
docs/                 OCR 使用说明、双语示意图与本文
locale/、icon.svg      插件管理器中英文展示信息与图标
.github/              问题模板和持续集成，不随插件打包
```

`lib/` 就是自维护源码和可分发入口，不再复制一套 `src/`，不需要构建或安装 Node 依赖。`python/ocr/` 保留共享引擎及其 CLI，运行时不依赖开发启动器或测试目录；独立预览中的视觉排除仍是实验功能，不能作为正式接收的自动过滤依据。

`.preview/` 只存可复用的本地 OCR 依赖，不提交或打包；`dist/` 只放本次生成的安装包。不要将下载的宿主源码、解包参考、旧安装包、缓存、截图或临时验证页面堆进运行时代码目录。

## DSH 契约与参考

遵循官方的单包 bundle 形式，保留 ESM `name`／`apply` 入口和裸包名 patch，不自建 profile，也不为了模仿官方 monorepo 引入多包或 TypeScript 构建：

- [官方插件打包与安装](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/docs/user/develop/basic/publish.md)：`dsh.bundle.patch`、`engines.dsh`、`files` 和预构建 tarball。
- [客户端模块协议](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/client/modules/README.md)：`exports["./client"]`、Web 平台和 `__ModuleLoader__.load({ id, factory })`。
- [插件生命周期](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/docs/user/develop/framework/index.md)：服务注入、effect 和卸载清理。
- 参考 [translator 的调用取消／清理](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/experimental/translator/src/index.ts)、[cot-translation 的 Host/Client 包](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/experimental/client-ui-cot-translation/package.json) 与 [sidebar 的 slot 注册](https://github.com/deepseek-ai/deepseek-harness/blob/ce7073d51254c26cd63b22a60835b8f948deb447/packages/client/ui-sidebar/src/client/index.ts)。这些是参考实现，不是要求复制其全部依赖和工程工具。

`dsh.client.inject` 声明包依赖关系，不替代客户端服务 `inject` 或 `slots.inject`。React 和 UI primitives 从 DSH 的共享模块表获取，不另捆绑第二份 React。Host 目前仅依赖 Node 内置模块和本包相对导入，不需要额外生产依赖；未来导入 DSH 共享实例时再按官方要求声明 peer／开发依赖。

## 运行边界

- [Host 入口](<../lib/index.js>) 等待所需服务，在注入的插件作用域通过 [传输适配器](<../lib/rpc-transport.js>) 注册 `/api/dsh-vrc-translate/` 下的固定 Fetch 路由，客户端仍使用 Connection 的 RPC envelope。由 DSH 共享 `/api` 通道统一执行 Host／Origin、身份认证及 owner 权限检查，不自建无认证 HTTP handler。某些 DSH 版本的自定义 `connection.rpc.handle` 会在服务提供者的定义作用域读取 `webServer`，触发 `cannot get property "webServer" without inject`；仅给调用插件添加依赖不能修复，因此 0.6.8 改用公开的 `connection.fetch.register`。不通过 `ctx.root` 读取服务或持有路由；通过单个 disposer 停止接纳、取消工作、等待已开始的持久提交并注销处理器。
- [会话运行时](<../lib/host-runtime.js>) 串行提交数据，独立管理翻译会话、模型和一次性预览；不注册原生命令、Agent 或原生历史投影。
- [模型接口](<../lib/llm-core.js>) 仅使用 DSH 的 `llm.prepareCall`／流式接口，携带稳定的插件会话／消息标识，不启动编码 Agent，不传工具。`onText` 只提供有效的完整译文快照（最终块可能覆盖先前增量），不提供 reasoning；`onTiming` 报告准备和首个非空可见译文耗时。缓存亲和性请求头由 DSH 适配器处理，不在插件中硬编码密钥或全局请求头。
- [会话存储](<../lib/session-store.js>) 严格校验当前文字格式 v2 和带可选 OCR 扩展的 v3；未确认 OCR 内容不扩展持久数据。不猜测历史发送状态。未知或损坏格式拒绝读取，保留原文件。
- OCR 按需懒加载：[桥接器](<../lib/ocr-bridge.js>) 仅启动指定的本地 Python helper；[初始化器](<../lib/ocr-setup.js>) 只由显式操作执行。NDJSON 协议版本、存储格式版本和 Python／模型校验版本各有实际用途，不能当发布记录清掉。

## 响应延迟与流式协议（0.6.10）

- `settings-get` 的 `capabilities` 含 `translation-stream-v1` 时，前端可在原 `translate` POST 上带 `Accept: application/x-ndjson`。请求仍是现有 RPC envelope；不添加旁路、不启动第二个服务器。旧请求仍返回 JSON。
- 每行是 `translation-text { rpcId, text }` 或唯一终态 `server-response { rpcId, result }`。临时全文快照不含 preview、历史或推理。服务端按背压最多保留一个已入队帧和一个最新快照；终态仅在校验、持久提交后返回。前端校验关联 id、类型、UTF-8／字符／长度、终态和 EOF；截断、重复终态或非法内容均不发送、不重新调用。未终结单帧的前端缓冲上限为 32 Mi UTF-16 单元，极大历史超过此值需重新读取历史，不能把失败当作未保存。
- 当前安装版 Connection 客户端没有公开 raw-fetch 方法。前端遵循 Connection 自己的 composition：有 `globalThis.__DSH_TRANSPORT__.fetch` 时使用它，无 transport 时使用页面相对路径 `api/...` 的 fetch。遇到自定义 `transport.rpc` 或没有 fetch 的 transport 时，在请求前使用 `connection.rpc.call` 整包路径，不擅自回退到本机。两种路径都使用共享 `/api` 的身份、Host/Origin 和 owner 检查。
- 编辑／切换／离开时中止当前译文请求，同时撤销 Host 预览；流取消传给模型，但已开始的保存继续完成。自动发送只接受完整成功终态，且还要满足当前会话／操作 epoch 与预览校验；临时文本从来不是发送内容。
- 连续草稿修改在同一个本地翻译代次复用清除预览结果／进行中的请求；新翻译前仅等已有清除请求或显式重试失败清除，不额外发一次串行 clear。新翻译自身仍原子撤销旧预览。会话边界等操作保留显式撤销。Host clear 不再复制整个会话库或排在写事务后面，仅以已提交内存检查会话存在；冷启动共用初次加载。尚未提交的 create/delete 不代表已提交状态。
- `translate` 返回 `messageId`、`timings`：`preflightMs`、`prepareMs`（可缺）、`firstTextMs`（可缺）、`modelMs`、`saveMs`、`hostTotalMs`。默认单调时钟；`modelMs` 与历史 `metrics.durationMs` 同口径，包含 prepare 和首字等待。save 包括事务排队、校验、原子历史保存与返回复制；hostTotal 截止历史保存完成，明确不含诊断文件写入和响应传输。OCR receive 仍用原整包路径。
- [独立耗时存储](<../lib/timing-store.js>) 将 `{version:1, records:[{sessionId,messageId,host,client?}]}` 存到会话文件路径加 `.timings.json` 的旁路文件。宿主收到已完成、有效并保存的译文后，记录 host 测量；失败则保持翻译成功并附 `timingWarning`，绝不暗示需要重新调用模型。文件严格校验、原子替换、串行更新；损坏内容不会用空数据覆盖。内部会话数据仍是 v2/v3，API 在返回副本时为对应消息附加 `timing`，不会把诊断字段送给模型。重置上下文／切换模型保留历史测量。
- `settings-get.capabilities` 含 `message-timings-v1` 时，客户端在特定消息进入界面后的 effect 中，通过认证 `/api/dsh-vrc-translate/message-timing` 回传 `{sessionId,messageId,client:{clientTotalMs,clientFirstTextMs?}}`。不依赖可被确认／取消动作改变的预览 epoch；发送和输入不等待这次回传。后端只接受已存在会话、消息和 host 记录，字段只允许有限非负整数（最多 24 小时），禁止覆盖 host 数据；相同上报幂等，不同上报冲突拒绝。客户端测量明确标为上报值，不与后台时钟混算。
- 回传响应只更新匹配消息的 `timing`，不使用整包 accept，避免迟到响应覆盖新草稿、会话、模型、预览或上下文。失败显式显示本条状态，可手动仅重试元数据，禁止自动重试模型／发送。重开页面直接读取已保存记录，不重新计算旧消息的页面耗时。
- 每条历史都有固定「耗时详情」按钮，包括没有测量的旧记录；没有任何数据时显示未记录而不是隐藏入口或写零。旧后台可继续翻译，但本页新测量会标记未持久保存。0.6.9 的临时顶栏设计在重新读取／挂载时丢失；本版本移除该依赖，并覆盖预览确认／取消先于被动 effect 的竞态。
- 会话删除后清理关联诊断；客户端上报的会话准入与删除事务串行，避免删除完成后重新创建对应记录。跨文件不能原子提交，清理失败返回 warning，不复活已删除会话。插件 dispose 等待已开始的诊断提交。

## 检查与测试

需要 Node.js 22+。项目无 Node 第三方依赖，直接在项目根目录运行：

```powershell
node scripts/check.mjs
node --test test/*.test.js
```

也可使用 `pnpm check`、`pnpm test`。受限 Windows 环境若测试隔离子进程管道被拒绝，可在支持该选项的 Node 上使用 `node --test --test-isolation=none test/*.test.js`；不要因此改变插件运行权限或去掉断言。

Python 测试仅需要图像依赖，无需下载 OCR 模型。在干净的 Windows x64 环境可使用 Python 3.11 虚拟环境，或复用 [手动环境](<ocr.md#手动环境>)：

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --only-binary=:all: numpy==2.2.6 opencv-python-headless==4.11.0.86 Pillow==13.0.0
python -B -m unittest discover -s test/python -p "test_*.py" -q
```

测试引导只添加项目的 Python 模块路径，无需全局 `PYTHONPATH`。Node 测试用模拟模型、假 OCR 子进程和临时回环 UDP 端口，不调用真实模型、不发往 VRChat 的 `9000` 端口；Python 测试用合成图像和假窗口／采集器，不进行真实采集。单元测试通过不代表游戏场景的识别准确率。

真实 Cordis／Connection 契约测试位于完整源码的测试目录，不随安装包分发。运行时设置 `DSH_CONTRACT_MODULE_ROOT` 指向可信 DSH 的 `node_modules` 目录（ASAR 安装需先提取所需模块至临时目录），再执行 `node --test test/rpc-cordis.test.js`。未设置时明确跳过，不以模拟服务冒充真实集成通过。夹具将 Connection 与 WebServer 放在两个独立插件提供者中，复现定义作用域的依赖检查，并验证实际入口、不同启动顺序、认证／来源／owner 检查及卸载清理；将服务直接放在根作用域会掩盖本次故障。

结构检查覆盖入口、运行时导入／资源闭包、Python helper、前后端版本一致、文档本地链接和发布白名单。新增运行时文件时同步检查实际打包结果，不能只保证工作目录可运行。

## 本地调试

以下命令需要正常 Windows 图形桌面和已安装的本地依赖；只有手动执行预览／probe 才会采集：

```powershell
python python/ocr/capture_probe.py list --json
python python/ocr/capture_probe.py preview
python python/ocr/ocr_probe.py check
python python/ocr/ocr_probe.py preview
```

完整源码中也可双击 `tools/capture-probe/preview.cmd` 或 `tools/capture-probe/ocr-preview.cmd`。独立工具不调用翻译模型或 OSC，预览不保存图像；只有显式 `snapshot --out <path>` 才写入一张图片，请留意隐私。句柄只使用当前枚举值，不跨重启复用。

## 打包

项目设为 `private: true` 防止误发布 npm；不影响 GitHub 分发、本地安装或 `pnpm pack`。不添加 `prepare`／安装时构建，不在安装插件时下载 OCR 环境。发布工具使用 Node.js 24、pnpm 11 和 Python 3.11：

```powershell
pnpm check
pnpm test
pnpm run test:python
pnpm pack --pack-destination dist
python -B scripts/verify-pack.py
```

`prepack` 会再次执行结构检查。安装包仅包含 [清单](<../package.json>) 允许的运行时源码、展示资源、文档、patch 和许可，不含测试、开发脚本、预览启动器、第三方依赖或模型。完整源码中的开发命令和启动器不随安装包分发；tarball 安装用户使用面板即可。校验脚本按清单版本检查归档与源文件，成功后在同一目录生成 `.tgz.sha256`。

发布前同步清单和前端版本、更新 [更新记录](../CHANGELOG.md) 和安装命令示例，检查 `git diff --cached --check` 与 `git status --ignored`。确认测试通过后，为相同提交创建 `v版本号` 标签，在 GitHub Releases 中上传对应 `.tgz` 和 `.tgz.sha256`。CI 只做检查，不推送标签或发布包。不要上传工作目录压缩包、游戏截图、会话数据或权限恢复资料。

### 维护插件市场索引

`main` 根目录的 `index.json` 是独立发布的 DSH 格式 1 索引，不进入插件安装包。由于项目保留 `private: true` 防止误发 npm，DSH 的参考生成器会跳过本包；本项目直接维护 Git 来源条目。

1. 先推送通过测试的版本提交与标签。用 `git rev-list -n 1 v0.6.11`（替换为新标签）取 40 位提交号，不要使用附注标签对象的哈希或 `main`。
2. 另作一次索引提交：在 `versions` 中添加新版本，保留旧版本，填写实际发布时间（Unix 秒）、对应版本 `engines.dsh` 和 `source.commit`。同步更新 README 的直装地址和索引图标引用。
3. 用 `node --test test/package.test.js` 检查名称、版本来源和兼容范围。发布前用 DSH 的 `parseMarketIndex` 校验 Git 与 Raw 两种来源，核对 `marketInstallTarget` 指向发布提交。推送后在「发现」刷新，不要为更新索引移动发布标签。

本地链接修改代码后需完全重启 DSH 才能替换已缓存的 Host 模块。修改清单、入口或资源路径时，同时复核前端和后台；不要把单独刷新页面当作宿主已加载新代码的证据。
