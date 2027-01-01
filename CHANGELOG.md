## 0.8.136 — 2027-01-01

### 适配酒馆 1.20.2（补丁层；前端 1.20.0 不变）

- 1.20.2 是 1.20.1 的热修（20 个提交、31 个文件）；与补丁目标重叠的只有 `public/script.js`、`public/scripts/backgrounds.js`、`src/endpoints/chats.js` 三个文件。
- 新增官方原版归档 `upstream/files/1.20.2.json.gz`（官方 tag `1.20.2`，commit `ee4bd4fd7bcafc58e35bbad0df2af8b8498859e4`），36 个在用补丁的 `supports` 上限从 1.20.1 扩到 1.20.2；`compatibility.json` 记录 1.20.2 声明 36 个、实测命中 36 个。
- **`chat-append-server`**：1.20.2 把 `trySaveChat` 的并发校验从 `ctimeNs` 改为 `mtimeNs`（只改文件元数据也会更新 ctime，继续比 ctime 会误报“文件已变化”）。`/append` 自己的校验同步改用 `mtimeNs`，并注明原因；`chat-append-client` 与 1.20.2 的 `saveChat` 锚点仍命中，其余补丁目标未变。
- **版本闸门修复**：补丁声明 `upstreamFixedIn` 且当前酒馆已达到该版本时（如 `st-6250-card-replace` 自 1.20.0 起由官方修复），不再被当作“启用但未审计”的补丁参与物化/升级预检，也不挡版本闸门。否则 1.20.x 全新安装或开关里没有显式关过它的机器会被 `version-gate` 整次拒绝（云端 1.20.2 实测闸门正是被它挡住）。
- 其余常驻功能不受 1.20.2 改动影响：1.20.2 改动的 TTS、生图、CORS 代理、聊天导出、变量接口和前端 `Generate` 群聊参数均不在小美化集/小优化集的调用路径；后端生成恢复直接写聊天文件并轮换 `chat_metadata.integrity`，与新的 mtime 校验不冲突。小美化集的聊天顶栏、全局查找、归档/导出、音频播放均未使用被改接口。
- 测试：`audit-originals` 17 个版本全部通过（1.20.2 36/36）；`test-originals` 17 个版本；`test-materialize` 39/39；在官方 1.20.2 原版树上实际物化 16 个目标文件、0 conflict，14 个 JS `node --check` 通过；`verify:backend` 8 项通过。
- 升级提示：已有物化文件在部署后需重放一次（`materialize.mjs --patches materialized` 或面板补丁对账）并重启酒馆，补丁才会在 1.20.2 上重新生效。
- 云端实测（2027-01-01）：部署 0.8.136 后重放物化 18 个文件（18 patched、0 modified/unmanaged/missing），重启后 smoke 中英文全过、compat canary 通过（37 个补丁：applied 36、official-fixed 1；23 个开关启用；物化 18/18）。
- Docker 自定义 Python 镜像的默认 `ST_IMAGE` 从写死的 1.19.1 改为官方 `latest`（稳定版）；README 手动构建示例同步去掉写死版本。一键脚本 `--with-python` 仍会读取当前容器版本并显式传 `ST_IMAGE`；读不到版本时改为明确报错，不再默默回退到 1.19.1。

## 0.8.135 — 2027-01-01

### 启动加速：分档加载改为「首屏就绪 + 浏览器空闲」推进

- 旧行为：首屏档立即；聊天档在 `APP_READY` 后固定等 3 秒；按需档在聊天档完成后再固定等 12 秒。相当于用同一套秒数套所有设备：快的设备白等，慢的设备可能恰好在最忙时开工。
- 新行为：首屏档立即；其余档先等 `APP_READY` 并取得浏览器空闲槽位。聊天档全部结束后，再等到下一次空闲才启动按需档。正常路径不再按固定秒数开始下一档。
- 浏览器支持 `requestIdleCallback` 时使用它；Safari / WebKit 没有该 API 时退到「让出一帧」（`setTimeout(0)` + `requestAnimationFrame`）。`requestIdleCallback` 的 timeout（10 秒）只作页面长期不空闲时的兜底，不是分档节奏。
- 在 `activateExtensions()` 入口提前接住 `APP_READY`，避免首屏档加载较慢时错过事件后卡住；`APP_READY` 监听失败才退回首屏遮罩检测。
- 用户打开顶部菜单、设置或扩展菜单（`#top-settings-holder` / `#top-bar` / `#extensionsMenuButton` / `#extensionsMenu`）时，会提前唤醒待加载的档，不再等空闲槽位；全部加载完后移除该点击监听。只响应真实用户点击（`event.isTrusted`），酒馆启动时自己触发的程序化 click（例如自动点连接按钮）不会误唤醒。
- 聊天档把 `third-party/JS-Slash-Runner`、`third-party/ST-Prompt-Template` 也算进去（它们参与聊天渲染/提示词处理），不再和 TTS、向量、画图等一起等到按需档；其他第三方扩展仍在按需档。
- 新增 `tools/test-defer-scheduler.mjs`：用假 `APP_READY`、空闲回调和点击事件直接加载补丁里的调度代码，覆盖首屏前不加载、聊天档只等空闲、按需档等聊天档完成后的下一次空闲、真实菜单点击跳过空闲、程序化 click 不唤醒、无空闲 API 时按帧推进、完成后移除监听，共 5 项。`verify:backend` 从 7 项变为 8 项（加入本测试）。
- 补丁后文本改为 4 个 hunk（新增 `activateExtensions()` 入口的 `APP_READY` 监听），`test-materialize` 38/38 通过；本地物化后的 `extensions.js` 通过 `node --check`。
- 升级后需要重放一次补丁才会把新调度写进酒馆源码（`POST /patches/reconcile` 或 materialize 重放）；本次云端预览部署后已重放并验证。
- 云端实测：自然启动下 `APP_READY` 后 **37ms** 开始聊天档（旧固定等待 3 秒）；按需档在聊天档脚本结束后约 **1.8 秒**开始，包含了 `ST-Prompt-Template` 的激活钩子与下一次空闲等待（旧固定等待 12 秒）。扣住空闲回调时，首屏档后 / 聊天档后都只请求一个空闲槽位；真实点击顶部菜单可取消第二个空闲回调并立即加载按需档。自然启动 8/8、受控空闲 9/9 通过；冒烟与兼容性金丝雀通过（物化 18 个文件，0 modified/unmanaged/missing）。

### 修复：TTS 入口被版本号缓存破坏后出现双模块（EdgeTtsProvider 初始化报错）

- 复现：云端按需档加载 TTS 时，`tts/index.js?v=1.0.0` 与 provider 反向 import 的无查询串 `./index.js` 被 ESM 当成两个模块，`EdgeTtsProvider` 在初始化前被访问，报 `Cannot access 'EdgeTtsProvider' before initialization`；接下来 `activate` 钩子也失败。这正是之前用户启动诊断里 19.5 秒抓到的那条报错，旧调度下要到延迟档才触发，因此旧冒烟窗口经常看不到。
- 修复：`ext-js-cache-bust` 对系统 TTS 扩展不再给入口拼 `?v=`（`addExtensionScript` 与 `callExtensionHook` 两处一致），让 TTS 入口和 provider 的相对 import 落在同一个 URL 上；其他扩展（含第三方）的缓存破坏保持不变。
- 说明：这个报错不是新调度引入的，但新调度把按需档提前到约 13 秒开始，旧的云端冒烟等待窗口会稳定遇到它，因此本轮一起修复。
- 云端验证：`tts/index.js` 只加载一次（`/scripts/extensions/tts/index.js`，无查询串），`activate` 钩子正常完成，不再出现 `EdgeTtsProvider` / `callExtensionHook` 报错；冒烟与兼容性金丝雀通过。

## 0.8.134 — 2027-01-01

### 修复：补丁尾标记按文件类型生成，HTML/CSS 不再泄漏可见文字

- 根因：`materialize.mjs` 的 `withMarker()` 给所有被物化文件都追加 JS 注释 `// [stmd-patched: ...]`。目标是 `public/index.html`、`public/login.html`、`public/scripts/templates/welcomePanel.html` 时，浏览器会把 `</html>` 后面的 `// ...` 当正文文本渲染——主题透明/顶栏透出时能看到 `//[stmd-patched: st-logo-splash-config,early-bridge,modulepreload-core,template-preload]` 之类的字样；`public/css/mobile-styles.css` 里的 `//` 也不是合法 CSS 注释。
- 现在按目标扩展名生成标记：`.html` / `.htm` → `<!-- [stmd-patched: ids] -->`，`.css` → `/* [stmd-patched: ids] */`，JS 等 → `// [stmd-patched: ids]`。`MARKER_RE` / `stripMarker` 同时识别并剥离三种新格式与旧的 `//` 格式（兼容已物化文件）；下一次 `materialize()` 会自动把旧标记迁移成正确格式。
- 为 journal 丢失 / 清场 salvage 增加 `sameMarkedProduct()`：只比较去掉尾标记后的正文，容许旧 `//` 与新的 HTML/CSS 注释格式互换，旧物化文件不会被误判成外部改动。
- 测试：`tools/test-materialize.mjs` 按扩展名断言标记；新增旧标记兼容、迁移、还原回归；38/38 通过；`test-installer-flow`、`test-originals` 通过。
- **升级后需要重放一次补丁**才能把磁盘上已有的旧标记改成 HTML/CSS 注释：部署 0.8.134 后运行 `node /opt/tavern-tools/services/plugins/tavern-tools/materialize.mjs --patches materialized --root /opt/tavern-tools --st /root/SillyTavern-1.19.1`（或面板补丁对账）。只更新程序不会自动改已有物化文件。

## 0.8.133 — 2026-12-30

### 修复：0.8.131 的 `agent: false` 被酒馆 SSRF 过滤代理拦掉，导致代理每次 504 并退化为无捕获直连

- 云端实锤：`/gen-proxy` 返回 504，原因文本为 `Blocked request to private IP address: 127.0.0.1 ... privateAddressWhitelist.allowedRanges`；同时所有真实生成的 `[tt-gen] finish` 都是 `status=error text=0`，前端走 `safe-retry` 直连后失去后台捕获，切后台即断。
- 根因：酒馆 1.20.1 会把 `https.globalAgent` / `http.globalAgent` 换成 `PrivateRequestAgent`。Node 在 `agent: false` 时用 globalAgent 的构造器新建 Agent，拿到的是**空白名单**的 PrivateRequestAgent，连 `127.0.0.1:8000` 也被拦。0.8.131 为避免 keep-alive 复用而加的 `agent:false` 是回归；0.8.130 用默认 globalAgent（已允许 127/8）所以正常。
- 现在显式使用 Node 自带 `new https.Agent({ keepAlive:false, rejectUnauthorized:false })` / `new http.Agent({ keepAlive:false })`：既不复用连接（保留 connect/secureConnect 判定），也不经过酒馆的私网过滤代理；目标固定为 `127.0.0.1`，target 仍用 `/api/backends/` 白名单校验。
- 代理错误增加 `console.warn('[tt-gen] proxy-error ...')`（id/port/secure/code/message，不含正文）与诊断事件 `proxy-error`（errorName、safeRetry 原因），以后这类问题可以直接从日志/导出的诊断里看到。
- `tools/test-gen-proxy.mjs` 增加第 8 个场景：模拟酒馆把 `https.globalAgent` 换成会拦截私网的过滤代理，确认显式核心 Agent 仍能把 `/gen-proxy` 转发到本机 HTTPS 上游。

## 0.8.132 — 2026-12-30

### 恢复诊断账本与导出接口

- 新增 `gen-diagnostics.mjs`：只保存白名单结构化字段的轻量账本（`generations/gen-events.jsonl`，最近 7 天、约 500 条，滚动紧凑），日志里绝不保存聊天正文、聊天标题、请求头或密钥；写入失败不影响生成。
- 新增 `POST /generation/event`（前端批量上报，单批最多 50 条，返回 `{ok,accepted}`）与 `GET /generation/diagnostics?limit=300&chat=...`（最近事件 + 当前聊天的脱敏捕获摘要 + 后端/酒馆/Node 版本；`no-store`）。两个接口都在现有管理员闸门之后。
- 服务端记录 `proxy-start / finish / stop / commit / commit-resume / ack` 事件（只记 id、类型、位置、长度、原因等元数据）；`ack` 被拒时把磁盘校验详情放在 `errorName`。
- 修掉「用户停止后，销毁请求触发的 error 又把捕获状态从 stopped 写成 error、并重复记 finish」的问题（`finishCapture` 幂等）；停止后的请求不再被误判为 HTTPS 首跳失败而回退重发。

### 启动续排未提交捕获

- 新增 `genCapture.listStored()` 与 `genCommit.resumePending()`：服务启动后扫描磁盘上已完成、未提交、未被 ack 的捕获（normal/regenerate/swipe/continue，7 天内），按剩余 30 秒延迟重新排程；`TT_GEN_COMMIT_DELAY_MS` 仍可调。最多优先恢复最近 100 条，失败不影响启动。
- 修复重启后 `claimCapture` / `markCommitted` 只认内存捕获、会报 `not-found` 的断点：现在先从 `<id>.json` 恢复进内存再认领/标记，并写回 `backendCommitted` / `committedIntegrity`。端到端测试验证「重启续排 → 到点真正写入聊天文件」。

### 测试

- 新增 `tools/test-gen-diagnostics.mjs`（8 项：白名单脱敏、截断、批次/上限、重启加载、写入失败降级、捕获摘要脱敏）；`test-gen-commit` 20 项、`test-gen-capture` 15 项、`test-gen-proxy` 7 场景、`test-routes` 24/24。`verify:backend` 现共 7 项（加入生成诊断测试）。

## 0.8.131 — 2026-12-30

### P0：生成代理不再自动重复调用模型

- 新增 `decideProxyFailure()`：只有 HTTPS 首跳在 TLS 握手完成前失败（请求确定还没写出）才允许退回本机 HTTP；只有确实没到达酒馆、且没有超时，才给响应加 `x-tt-proxy-safe-retry: 1`。
- 生成请求记录连接阶段（HTTP `connect` / HTTPS `secureConnect` / 已收到响应 / 已超时）；一旦可能已到达酒馆，出错或超时都不再重发。`agent: false` 禁用 keep-alive 连接复用，避免复用时无法判断请求是否已发出。
- 超时 504 不再自动重试、不带安全重试头；代理自己造的错误才带 `x-tt-proxy-error`，上游返回的 502/504 原样透传。新增 `finishOnce` 防止超时与 error 重复结束捕获。
- 新增 `tools/test-gen-proxy.mjs`：7 个代理场景（HTTPS 首跳失败可退回、到达后出错不重发、超时不给 safe-retry、上游 504 透传、连续 HTTPS 不复用误判等）。

### P0：完成标记，避免清理后正文变短被当成半截

- `findCaptureIndex` / `captureOnDisk` / `applyCaptureToChat` 把带本次 `stmdGenId` 且 `stmdGenFinal === true` 或 `stmdBackendFormatted === true` 的消息视为完整；同时检查消息顶层 `extra` 与 `swipe_info[*].extra`。
- 没有完成标记的半截仍严格判断；别的捕获 id 的完成标记不生效。ack 与 30 秒后的直接写入都不会再把前端格式化后的短正文误判为半截、再覆盖回原文。

### P2：按角色目录 / 群聊目录定位聊天文件

- 新增 `resolveChatFile(chat, meta)`：群聊按 `group chats/<chat>.jsonl`；角色聊天按 `chats/<meta.speaker.avatar 的目录>/<chat>.jsonl`（兼容 `.png` 后缀）；找不到或重名时宁可不写并记录原因。
- basename 索引改为“同名文件列表”，不再互相覆盖；只有旧捕获没有头像/群聊信息时才允许唯一 basename 匹配，多份同名返回 `ambiguous-basename`。
- `no-chat-file` 日志与 ack 409 响应都带上具体 `detail`。

### 验证

- `test-gen-commit` 16 项、`test-gen-capture` 13 项、`test-gen-proxy` 7 场景、`test-routes` 24/24 通过；`verify:backend` 现在跑 6 项（含生成捕获、提交、代理安全重试）。

## 0.8.130 — 2026-12-30

### 后台直接写入：把新 integrity 交给前端

- `gen-commit` 在写聊天文件时会把轮换后的 `chat_metadata.integrity` 随捕获的 `committedIntegrity` 保存；`/generation/sync` 返回给前端。
- 前端据此把本地 `chatMetadata.integrity` 对齐后再用 `saveReply` 增量保存，避免整页重载才能通过酒馆的完整性检查。

## 0.8.129 — 2026-12-30

### 后台生成：日志补上生成类型/位置

- `[tt-gen] proxy/meta` 日志增加 `type` 与 `index`；`[tt-gen] finish` 日志也带 `type/index`，便于区分 normal / regenerate、定位锚点。
- 不改变写入行为。

## 0.8.128 — 2026-12-30

### 后台生成：ack 前以聊天文件为准

- `/generation/ack` 增加磁盘验证：除用户明确丢弃、无内容、过期、回退失败等外，`saved` / `already-in-chat` / `backend-committed` / `backend-formatted` 等都必须能在聊天 JSONL 里找到这条**完整**回复才允许删除捕获；找不到就返回 409 `not-persisted` 并保留捕获。
- 修复事故：前端可能只在内存里有回复（带捕获 id）而磁盘没写成功，却按 `already-in-chat` 删了捕获，刷新后旧记录还在、新回复彻底丢失。

## 0.8.127 — 2026-12-30

### 后台直接写入：给前端补跑清理/正则留锚点

- 后端直接写入的消息带 `stmdBackend` 与 `stmdBackendRawHash`（写入时正文的哈希）；前端回来补跑 `cleanUpMessage` / 正则前，用哈希确认正文未被用户改过，改过就不覆盖。
- `continue` 直接写入时记录 `stmdPrevReasoningLen`，前端补跑时只对新追加的思维链做正则，不重复处理原有思维链。
- 后端写入仍是原文；格式化由前端完成（不调用模型 API）。

## 0.8.126 — 2026-12-30

### 后台生成：服务端直接写聊天文件（只在生成期间）

- 新增 `gen-commit.mjs`：主生成（normal / regenerate / swipe / continue）结束后延迟 30 秒（`TT_GEN_COMMIT_DELAY_MS` 可调），若捕获仍在且未被浏览器认领/ack，就按 `meta` 锚点核对聊天 JSONL，直接追加 / 替换 / 滑动 / 续写回复；临时文件 + rename 原子写，写后回读校验，失败恢复原文件；写前用 claim 互斥，写后标记 `backendCommitted`（不删捕获，等前端确认或 TTL）。没有进行中的生成、没有 meta、正文为空、锚点对不上时都不写。
- `gen-capture`：`claimCapture` 允许 `error` / `stopped` 但已有内容的捕获（以前一直返回 `not-ready`，前端恢复会卡住）；序列化增加 `backendCommitted` / `committedAt` / `committedIndex`。
- 日志：捕获结束时仍记录 `[tt-gen] finish …`；新增 `[tt-gen] commit id=… ok=… index=…`，可查后端是否直接落盘、落在第几条。
- 说明：后端直接写的是模型捕获文本，不经过浏览器里的 `cleanUpMessage` / 正则 / 变量 / 记忆 / 扩展事件后处理；浏览器若在线并正常保存，会在延迟窗口内 ack，后端不会重复写。

## 0.8.125 — 2026-12-30

### 后台生成恢复：流式响应头 + 捕获诊断

- `gen-proxy`：酒馆的 `forwardFetchResponse` 不设置 Content-Type，以前流式响应会被退回 `text/plain`，前端因此挂不上可续流包装。现在「请求体 `stream:true` 且上游 2xx、非 JSON」的响应标为 `text/event-stream; charset=utf-8`；非流式响应保持原样。切回前台 / 网络恢复时原始字节续流才能真正生效。
- 捕获结束时记录 `[tt-gen] finish id=… status=… text=… reasoning=… raw=…`（只记长度，不记内容）；`/generation/ack` 记录 `[tt-gen] ack id=… reason=… removed=…`，方便查一条捕获为什么被删。

## 0.8.124 — 2026-12-30

### 面板配套：后台生成恢复的补丁归位

- `POST /patches/group` 支持可选 `exclude: string[]`：分组总开关只改该组里未被排除的补丁；「启动加速」总开关不再联动已归到「后台生成恢复」下面的 `chat-append-client` / `chat-append-server`（它们改为在恢复面板里单独开关）。

## 0.8.123 — 2026-12-30

### 后台生成：原始 SSE 字节续流（仅内存、有上限）

- gen-capture 为主生成（normal / regenerate / swipe / continue）在内存保留原始 SSE 字节：每条上限 2 MB（`TT_GEN_RAW_CAP`）、全局上限 32 MB（`TT_GEN_RAW_TOTAL_CAP`，超出时先淘汰已结束的旧条目）；**不落盘**，生成结束 10 分钟后自动释放（`TT_GEN_RAW_KEEP_MS`），`ack`/删除捕获时立即释放。
- 新增 `GET /generation/raw?id=…&offset=N`：按已交付字节数返回剩余原始字节，二进制帧（4 字节大端长度 + 字节；长度 0 保活，0xFFFFFFFF 结束）；页面存活但网络断一下时，前端可把剩余原始 SSE 喂回酒馆自己的流式解析器。原始缓存不可用/offset 越界返回 410，前端退回「等结束再按酒馆原生流程写回」。

## 0.8.122 — 2026-12-30

### 后台生成：写入认领（claim/lease）+ 轻量轮询

- 新增 `POST /generation/claim` / `POST /generation/release`：同一捕获同一时刻只允许一个客户端写回聊天（租约默认 30 秒，可续租；过期后别的设备可接手；`ack` 删除捕获时租约一起清）。防多设备/多标签页同时 `saveReply` 的竞态。
- `GET /generation/get` 支持 `light=1`：只回 id/status/起止时间/字节数，不传正文与思维链（看门狗用）。
- `GET /generation/sync?light=1`：还在生成（running）的捕获不返回正文/思维链，已结束的照常带全文；避免每几秒重复拉越来越长的全文。

## 0.8.121 — 2026-12-30

### 后台生成：服务端只缓存、酒馆仍是聊天文件唯一写者

- 撤销未发布的 0.8.119/0.8.120 双写方案：删除 `chat-commit.mjs` 与 `chat-save-merge` 补丁，服务端不再写聊天文件、不再做磁盘保存对账（避免两个写者抢同一个 JSONL，也避免绕过酒馆的正则/事件/扩展后处理）。
- gen-capture 保留最近 8 条/聊天，TTL 从 24 小时放宽到 **7 天**（`TT_GEN_TTL_MS` 可改）；捕获新增 `mode`（normal / regenerate / swipe / continue）与 `meta` 锚点（生成时聊天位置、前后消息指纹、swipe 数、重新生成被替换的旧回复指纹、群聊说话人），供前端判断能否放回原位。
- `GET /generation/get?id=…[&offset=N&reasoningOffset=M]` 支持按已接收字符数增量读取（返回全量兼容旧前端 + `deltaText` / `deltaReasoning`）。
- `GET /generation/sync?chat=…` 只返回该聊天最近的捕获列表（含 running / 已结束与锚点 meta），不再读聊天文件、不返回 inDisk/disk。
- 新增 `POST /generation/ack`：前端确认「已通过酒馆收尾流程写进聊天」或用户选择丢弃后再删除捕获；未确认前一直保留到 TTL。
- 思维链继续单独捕获（`reasoning_content` / `reasoning` 与非流式兜底），供前端写回时交给酒馆自己的 saveReply。

## 0.8.118 — 2026-12-29

### 回退版（0.8.116/117 的 Safari bust 撤掉；版本号高于 0.8.117 让用户能正常更新回来）

- 0.8.116/117 给 persona 头像 URL 加了 `__stmdAvatarBust(s)` 方案；竺笋实测在桌面浏览器要重启、Safari 也不生效，且进主页头像又闪。已按他要求把代码回退到 0.8.115 状态（revert 提交 24277df）。
- `VERSION` 升到 0.8.118，**代码行为 = 0.8.115**（无 persona-avatar-bust-after-upload 补丁；getThumbnailUrl 的 persona 分支不带 `&b`）。这样仍装着 0.8.117 的用户在面板点更新能拿到回退版（版本号更高才会提示更新）。
- 新增清理（仅针对曾装过 0.8.117 的机器）：init 时若 `patches/perf/persona-avatar-bust-after-upload` 目录或 `state/patches.json` 里的同 id 键还在 → 删掉（0.8.117→0.8.118 是降级式回退，旧同步 `cp -a` 不删文件；不删会导致 0.8.118 的文案表里缺该补丁的 key）。
- 回退版不包含「改酒馆缩略图生成逻辑」的方案；那个还在讨论，没有动。

## 0.8.115 — 2026-12-27

### 改进（角色卡头像也源头直链 /avatar-display —— 消掉冷启动主页头像闪动）

- 诊断冷启动时间线：角色列表 100 张头像在 ~10.94s 全部先挂 `/thumbnail?type=avatar&file=…`，5ms 后被 `avatar-opt.js` 的 MutationObserver 换成 `/avatar-display/名字.jpg`。另外「主页最近聊天」列表被建了两轮：ST 原生 24 行（~17.59s）→ 小美化集 `RecentFolders`（主页文件夹，云上启用）拉完 /api/chats/recent 后 `replaceChildren` 重建 24 行（~18.86s），每行都是新 img → 再走一次 native→display，所以看得见闪。
- 扩展 perf 补丁 `persona-avatar-direct-url` 的 after：`getThumbnailUrl('avatar', file, t)` 在 file 以 .png 结尾时直接返回 `/avatar-display/<encodeURIComponent(文件名换 .jpg)>`（t 用 query）。**不读** `stmd.avatar.enabled`（那是人设头像优化开关；角色卡头像优化没有开关）。
- `avatar-opt.js`：`convert()` 识别 `/avatar-display/` 直链（`shownName`），对这类 img 也挂 error 回退：派生图缺失时退回 `/thumbnail?type=avatar&file=<base>.png`；`dataset.taAvatar='done'` 防止重复处理。原来的 `/thumbnail?type=avatar|/characters/` 转换仍保留（老引用 / 旧消息兜底）。`fixZoom` 的 /avatar-display 识别本来就支持。

## 0.8.114 — 2026-12-27

### 改进（人设缩略图「改引用」：getThumbnailUrl 的 persona 分支默认返回优化图 URL）

- 竺笋：头像优化别用前端扫描后换 src（先原生缩略图→闪一下→再换我们的图），直接把缩略图的引用改成我们的图，酒馆默认就引用它。
- 新 perf 补丁 **`persona-avatar-direct-url`**（target public/script.js，supports 1.14.0-1.20.1，默认开）：改 `getThumbnailUrl(type, file, t = false)`——当 `type === 'persona'` 且 `localStorage['stmd.avatar.enabled'] !== '0'`（小美化集「人设头像优化」开关，默认开）时返回
  `/api/plugins/tavern-tools/avatar-thumb?w=768&v=2[&t=…]&file=…`；否则走原生的 `/thumbnail?type=persona&file=…`。
  **file 放最后**（酒馆点头像放大用 `src.lastIndexOf('=')+1` 取文件名）。`t` 放 file 前面。
- 这样人设列表、聊天里的 User 头像（message.force_avatar）、当前人设预览、连接人设列表等一次渲染就引用优化图，**不再需要 AvatarOptimize 扫描换 src → 搜索/列表那次闪动也没有了**。原图 / 导出 / 上传 / 选人设等实际功能不变（缩略图只是显示 URL）。
- 老记录里已存着旧 `/thumbnail?...` 的 `force_avatar`（或任何遗留）仍由小美化集的 AvatarOptimize 扫描兜底；新 URL 不匹配其选择器，不会二次改写。
- 迁移：init 里 state 没 `persona-avatar-direct-url` 时继承 `persona-avatar-lazy` 的开关（无记录→默认开），开启则立刻 `materialize`（0.8.114 云上 state 的 persona-avatar-lazy=true → 自动启用）。
- 前端 1.19.128：AvatarOptimize.cleanup()/refresh()（关头像优化时）除了还原 stmdOrigin，还新增 revertDirectAvatarThumbs()：把源头上直接是 avatar-thumb 的图按 file 改回 /thumbnail?type=persona&file=…；再开启时 scan 会重新接管。

## 0.8.113 — 2026-12-27

### 迁移（新增的 st-logo-splash-config 继承 Logo 组开关）

- 0.8.112 的 `st-logo-splash-config` 是新补丁（defaultEnabled:false）。老用户原来 Logo 组开着、state 里只有 4 个旧 logo id，
  不迁移的话新补丁不会开 → `st-logo-splash-custom` 读不到 window.__stmdSplashConfig（自定义开场直接没了）。
- init 里照 0.8.101 `st-logo-splash-custom` 的先例加迁移：state 里没有 `st-logo-splash-config` 时，
  若旧 logo 组任意一个补丁是 enabled → 写 state=true 并 `materialize.materialize(ROOT, ST_ROOT, {})`；
  旧组关着/从没开过 → 写 false 不动源码。
- 云上我们手动调过 group toggle，状态已全 true，不受影响。其余用户升级后启动后端即自动迁移。

## 0.8.112 — 2026-12-27

### 修复（弱网时自定义启动画面退回默认：改成「改了就写死」的物化方案）

- 现象：用户弱网/游戏更新占满带宽时打开酒馆，开场变回默认（默认 Logo + 默认初始化文字）；根因是
  物化的 `st-logo-splash-custom` 在启动时 `fetch('/img/stmd-splash.json', {cache:'no-store'})` 才拿到
  logoSymbol/gearSymbol/text/layout，弱网下这个请求回不来就一直停在默认。
- 最终方案（竺笋：物化「改了就改了」，插件只在开启/关闭/读状态时运行）：
  - `writeSplashManifest()` 在写 `public/img/stmd-splash.json` 的同时生成静态
    `public/img/stmd-splash-config.js`：`window.__stmdSplashConfig = {...}`（`<` 转义成 \u003c）。
  - **新补丁 `st-logo-splash-config`**（logo 组，target `public/index.html`，supports 1.17.0-1.20.1，
    defaultEnabled false）：在 `<script type="module" src="script.js"></script>` 之前插入
    同步 `<script src="/img/stmd-splash-config.js"></script>`。只在 Logo 组开启时物化。
  - `st-logo-splash-custom` after 重写：**不再 fetch**；直接读 `window.__stmdSplashConfig`，
    `queueMicrotask` 套用（这时 splashLogo 已在同一次同步执行里 append；microtask 在首个 await 之前，
    赶首帧）；没有配置就完全保持酒馆原样。
  - 前端 1.19.127：撤掉 1.19.126 临时加的 SplashCache/localStorage 缓存（不需要了）；1.19.125 的
    「探测失败自动重试/online 重探」保留 —— 那是只针对**读取面板状态**的。
- 结果：改一次开场设置 = 后端写一份静态 JS；之后每次启动只是浏览器加载同源静态文件，**启动阶段零 fetch、
  不依赖后端在线/网络质量**；换设备、清 localStorage 也一致（不再有缓存过期/首次无缓存问题）。
- 部署：deploy:backend 0.8.112 后还需要把新 logo 补丁启用并物化
  （`POST /api/plugins/tavern-tools/patches/group {group:'logo',enabled:true}` 或 reconcile）；之后
  `/index.html` 含 stmd-splash-config.js，`/script.js` 不再含 stmd-splash.json 的 fetch。
- 备注：0.8.111 是当天云上预览过的 localStorage 缓存过渡版，已被 0.8.112 取代；0.8.111/0.8.112 都未 push。

## 0.8.110 — 2026-12-24

### 改进（聊天备份预览加角色名）

- `/backups/status`、`/backups/prune` 的 `wouldDeleteFiles` 每项新增 `avatar` 字段：按 ST `getBackupKey` 规则
  （中文头像名 hash 取前 8 位）从 `data/<user>/characters/*.png` 反查头像文件名（不含 .png）。
  例：备份 key `___1_526492e3` → 头像 `竺言蹊1`。
- 前端用 ST 的 characters 列表（avatar→name）把头像名变成角色卡显示名；查不到则为「未知角色」。
- tools/test-routes 的预览测试增加 avatar 字段 / 角色头像映射断言。

## 0.8.109 — 2026-12-24

### 改进（聊天备份清理：预览返回将删清单）

- `/api/plugins/tavern-tools/backups/status` 与 `/backups/prune` 新增 `wouldDeleteFiles` 字段：
  计划删的每份备份给出 `{ name, key, messages, size }`（只回展示所需字段，不回绝对路径）。
- 原因：preview 之前只回 `wouldDelete` 数量和 `savedMB`，前端根本拿不到「哪个聊天、哪个时间的哪份备份要删」。
- 配对小美化集 1.19.101 在预览回执里逐行列出文件名、消息数、大小，超过 60 条折叠为「还有 N 份未列出」。

## 0.8.108 — 2026-12-22

### 新增（启动画面：符号 / 位置 / 缩放）

- `state/splash-custom.json` 增加 `gearSymbol`、`logoSymbol`、`layout: { logo|gear|text: { x, y, scale } }`；`readSplashState()` 统一补默认（符号最多 12 个字符，x/y 夹 ±500 px、scale 夹 10–400%）。`/splash-settings` 可写这几项；`splashInfo()` 返回 `gearSymbol` / `logoSymbol` / `layout`。
- `writeSplashManifest()` 的 `stmd-splash.json` 增加 `gearSymbol`、`logoSymbol`、`layout`。上传 `custom-gear` / `custom-logo` 图片和「恢复默认」会清掉对应的符号（最后选的模式生效）。
- 配套源码补丁 `st-logo-splash-custom` 的 after 扩展：`logoSymbol` 时把 Logo img 换成同 `.splash-logo` 类的文字元素；`gearSymbol` 时把 spinner 的文字设成符号（去掉 fa-gear/fa-solid，保留 fa-3x/fa-spin 仍能转）；按 `layout` 用 CSS 独立属性 `translate` 与 `scale` 设置三项，不覆盖 fa-spin 的 rotate。
- 配套前端 1.19.89：Logo / 齿轮符号输入框、一个启动画面示意与三组 X/Y/缩放数值（保存/重置），全部走 `/splash-settings`。

## 0.8.107 — 2026-12-22

### 新增（perf 补丁：关闭的正则条目编辑/拖动不再重渲染整楼）

- 新补丁 `patches/perf/regex-disabled-no-reload`（`public/scripts/extensions/regex/index.js`，4 个 hunk，支持 1.19.1–1.20.1）：`runRegexScript()` 遇到 `disabled` 本来就原样返回，但酒馆的 `saveRegexScript()` 和 sortable `stop` 都无条件 `reloadCurrentChat()`。
  - 编辑保存：记下编辑前的 `disabled`（新建/移动 `existingScriptIndex === -1` 也算），如果前后都 disabled 就跳过 `reloadCurrentChat()`，仍 `loadRegexScripts()` 刷新列表；toggle 传同一个被原地改过的对象（`previousScript === regexScript`）时不跳过，保持原来必须重载的行为。
  - 拖动排序：比较排序前后「未关闭条目」的相对顺序，只拖关闭条目或启用序不变就不 reload；启用的相对顺序变了才 `reloadCurrentChat()`。
- upstream 1.19.1 / 1.20.0 / 1.20.1 官方档案补入 `public/scripts/extensions/regex/index.js`（新 target），`upstream/compatibility.json` 重写；`tools/test-materialize.mjs` 的硬编码目标文件数 +1（13→14 等）并全量通过 36/36。
- 配套小美化集 1.19.87 的补丁说明文案。

## 0.8.106 — 2026-12-22

### 修复（人设头像缩图错误地 immutable：换头像后必须清缓存）

- `/avatar-thumb` 曾把时间戳命名的头像当作“内容寻址”，回 `Cache-Control: public, max-age=31536000, immutable`。但酒馆改人设头像时用 `overwrite_name` 覆盖同一个文件（`uploadPersonaAvatar`），URL 不变 → 浏览器一年不回源 → 换完头像只能清缓存。
- 现在统一回 `Cache-Control: no-cache`：仍允许浏览器缓存，但每次用前带 `ETag` / `Last-Modified`（`sendFile` 自动带）向服务器校验；源文件 mtime 变了 → 缩图输出文件也变 → 立刻拿到新图。配合前端 1.19.83 的 `&v=2` 参数换 URL，甩掉旧浏览器里已经 immutable 的缓存。
- 角色卡头像不走 `/avatar-thumb`（只换 `User Avatars` / `type=persona`），不受影响。

## 0.8.105 — 2026-12-22

### 安全加固：扩展 git 参数注入、补丁 id 路径穿越、生成代理路径归一化

- **扩展变浅清理命令执行**：`extensions.mjs` 把扩展仓库 HEAD 分支传给 `git fetch --depth=1 origin <branch>`，恶意扩展可把 HEAD 造成 `--upload-pack=<cmd>` 触发命令执行。新增 `isSafeGitBranch()`（拒绝 `-` 开头、`HEAD`、控制字符/非法 ref 字符等），并在 `git fetch` 参数中加 `--` 终止选项；测试覆盖恶意分支。
- **补丁 id 路径穿越**：`/patches/apply`、`/patches/revert`、`/runtime-patches/toggle` 只接受单段补丁 id；`findPatchDir()` 本身也校验 `../` 等路径，越界 id 统一 400 `bad-id`。
- **生成代理目标归一化**：`/gen-proxy` 的 `target` 不再只做字符串前缀判断；先经 URL 解析并检查 `%2e%2e` 等归一化后的路径仍位于 `/api/backends/` 下，防止借 `/api/backends/../settings/get` 绕过范围。
- 路由测试新增：管理员闸门（无用户/非管理员 403、管理员通过）、补丁 id 拒绝路径穿越、扩展 git 分支注入防护；`test-routes` 23/23。
- 测试工具：`tools/test-materialize.mjs` 改用 `fileURLToPath(import.meta.url)` 解析仓库路径，支持工作副本放在中文/空格目录（避免把 `file://` 的百分号编码当本地路径）。
- 已知残余：无账户模式（`enableUserAccounts: false`）下 ST 把所有人视为 admin，终端/升级等危险接口依赖部署层访问控制（云上当前为 accounts 模式）；`gen-proxy` 仍为管理员权限；`meta.target`/journal 目标仍信任本地补丁文件；这些记录在审计报告里。

## 0.8.104 — 2026-12-22

### 补丁文案改为只在前端维护

- 隐藏修复 / 性能补丁 / Logo 补丁的 34 个 `meta.json` 删掉了 `title` / `why` / `fix` / `risk` 文案字段，只保留 id、目标文件、适用范围、hunk 等运行所需的技术字段。
- `GET /patches` 不再返回这些文案字段和通用 `hint`；`POST /patches/apply|revert` 的结果不再带 `hint`（面板本来就用前端的固定提示）。前端小美化集 1.19.69 起按补丁 id 从自己的 `messages/betaPatches.js` 取中英文；缺译文会露出 key 并在控制台警告，不会回退成后端中文。
- 这样以后新增或修改补丁文案只改前端，后端 meta 不再有第二份中文文案可漏；补丁行为/匹配/回滚逻辑没变。

## 0.8.103 — 2026-12-21

### 一键脚本：安卓上的 Debian/Linux 容器自动走手动模式

- 平台识别不再把它当 systemd 云酒馆：`PLATFORM=linux` 且没有 `/run/systemd/system` 时自动切到 Linux 手动模式，用 `install.mjs` 装到 `~/.tavern-tools`（同手动安装器），安装后按 Termux 的方式停旧酒馆、起 services 与 `start.sh` 并等 HTTP，不再调用依赖 systemd 的 `install.sh`。有 systemd 的云酒馆行为不变。
- 修 Python/Pillow 误判：Linux 依赖检查保存实际 `PYTHON_BIN`；apt 装完 `python3-pil` 后若默认 `python3` 仍不能 import PIL，会尝试 `/usr/bin/python3`、`/usr/local/bin/python3`，找到可用的就显式传给 `install.mjs --python`，并在面板桩里使用该解释器。
- 手动重装路径同样传 --python；保留原 Termux / Docker / 有 systemd 云酒馆分支。

## 0.8.102 — 2026-12-21

### 源补丁最低兼容版本补齐（官方 16 个主要版本逐版源码审计）

- 用 SillyTavern 官方 1.12.14 / 1.13.0–1.13.5 / 1.14.0 / 1.15.0 / 1.16.0 / 1.17.0 / 1.18.0 / 1.19.0 / 1.19.1 / 1.20.0 / 1.20.1 的官方 tag 源码补齐 upstream 归档（含此前未归档的登录页、欢迎页、connection-manager、shared、chats、eventemitter、mobile CSS），并重跑全版本审计。
- Logo 自定义：登录页 1.12.14–1.20.1；启动画面 Logo、欢迎页 Logo、旋转齿轮 / 初始化文字补丁 1.17.0–1.20.1（1.17 才引入 splash 结构；完整启动画面自定义最低 1.17.0）。
- 只认证到 1.20.1 的 openai-presets-lazy-connection-manager / openai-presets-lazy-shared 下探到 1.20.0；其余此前只认证到高版本的 perf/ios 补丁也按锚点命中扩到各自最低版本（如 chat-append-client 1.17、chat-append-server 1.15、early-bridge / event-slow-log 1.12.14、persona-avatar-lazy 1.13.2、stream-render-morph 1.16 等）。
- 修正 world-info-reuse 的旧声明：1.12.14–1.13.2 实际不命中，最低是 1.13.3。st-6250-card-replace 仍在 1.19.1 截止（1.20.0 上游已修）。
- 更新 upstream/index.json、compatibility.json（16 个版本 promised = verified，无缺失），test-materialize 排除默认关闭的 Logo 补丁后 36/36 通过。

## 0.8.101 — 2026-12-21

- 后续补充：`st-logo-splash-custom` 的 hunk 在写入自定义文字时加 `white-space: pre-line; text-align: center`，初始化文字支持换行（仍 ≤120 字）。

### 酒馆启动画面：自定义旋转齿轮与初始化文字（配合前端 1.19.53）

- `patches/logo` 新增 `st-logo-splash-custom`：在 `public/script.js` 创建启动遮罩后异步读取 `/img/stmd-splash.json`，可替换 `#load-spinner` 的 Font Awesome 齿轮为自定义图片（可按 `gearSpin` 去掉 `fa-spin`），并替换 `.splash-message` 的「Initializing…」文字（清掉 `data-i18n`，不被 locale 覆盖）。
- 新增 `POST /custom-gear`（图片 data URL，支持 PNG / JPG / WebP / GIF；GIF、WebP 保留多帧；只存固定路径 `/img/stmd-gear.png`，reset=删除恢复默认 fa-gear）和 `POST /splash-settings`（text ≤120 字、gearSpin 布尔），写状态到 `state/splash-custom.json` 并生成公开的 `/img/stmd-splash.json`。
- `POST /custom-logo` 不再强制 PNG：`inspectImage` 按文件头识别 PNG / JPEG / WebP / GIF，统一返回 mime；前端可把 GIF / 动画 WebP 原样上传（PNG/JPG 仍 canvas 转 PNG 缩到最长边 1024）。
- `GET /patches?group=logo` 增加 `splash: { text, gearSpin, gear: { available, custom, size, updatedAt, url, mime } }`。
- 迁移：旧 Logo 组（登录页 / 启动画面 / 欢迎页 3 个补丁）开着时，新补丁 `st-logo-splash-custom` 自动继承为开并物化一次；旧组关着或全新安装时默认关，不会擅自改源码。
- 新增 `st-logo-splash-custom` 的补丁元数据与 hunk（1.20.1）；`st-logo-splash` 等 3 个原有 Logo 补丁不动。

## 0.8.100 — 2026-12-21

### 酒馆本体升级：可用性统一要求酒馆目录是 git checkout

- 以前只有 Termux 手动路线检查 `.git`；systemd / supervisor 管服务的 Linux 上，zip 解压 / 手动拷贝的酒馆也会显示「酒馆本体升级」可用。点了会先自动还原物化补丁，再在 `git fetch --depth 1 origin ...` 失败（白还原、白等待）。现在 `/status` 的 `capabilities.tavernUpdate` 和 `/update/tavern`（GET/POST）都要求 `.git` 存在，否则标不可用并说明「酒馆目录不是 git checkout（没有 .git）…zip 解压 / 手动拷贝请按官方方式升级」。
- 支持范围不变：官方 git clone、按 tag 拉取的 detached HEAD、release 分支都行；要求 origin 能拉到官方 tag / release 分支。Docker 仍走镜像更新（面板禁用并提示）。前端 1.19.48 在「酒馆本体升级」的 ? 说明里同步标注了前提。
- test-routes 新增：canManageServices=true 且无 `.git` → 不可用；补上 `.git` → 可用。

## 0.8.99 — 2026-12-21

### 启动提速：修 ext-js-cache-bust 与 early-bridge 的 URL 不一致（bundle 被下载两遍）

- `ext-js-cache-bust` 的 `addExtensionScript` / `callExtensionHook` 只在 `manifest.js` **没有 `v=` 参数**时才追加版本号。小美化集的 manifest 自带 `bundle.js?v=1.19.43`，以前会被再拼成 `?v=…&v=…`，与 `early-bridge` 的 modulepreload URL 不同 → 202 KB 的 bundle 被下载两遍，第二次 230–250 ms，`loadedAt` 恰好卡在第二次下载后面（6/6 次冷启动复现）。
- 已经自带 `v=` 的扩展直接用原 URL（与预载一致，命中 modulepreload）；其它不带版本号的扩展行为不变。只改 URL 拼接，不改加载顺序与缓存语义。

### 修复：`world-info-reuse` 在 `updateWorldInfoList()` 里留了一行引用 `result` 的旧代码

- 验证 1.19.45 的「删除角色提示世界书」时发现：物化后的 `world-info.js` 在 `updateWorldInfoList()` 抛 `ReferenceError: result is not defined` —— hunk 只替换到 `if (result.ok) {`，后面原版的 `const data = await result.json();` 没被消费。导致**新建 / 删除 / 导入世界书后的列表刷新中断**，`deleteWorldInfo()` 也会在末尾抛错（删除请求本身已成功但调用方看不到 true）。
- 修法：把 `const data = await result.json();` 纳入 `hunk-0.before.txt`（与 1.19.1 / 1.20.1 原版一致），after 用已有 `data`，不再重复 `result.json()`；`meta.json` 的「只支持两版原版」不变。两个版本一起修。

## 0.8.98 — 2026-12-21

### 酒馆 Logo 替换：上传图片 + 物化补丁

- 新增 `patches/logo` 组（3 个文本补丁，`defaultEnabled:false`）：`st-logo-login`（public/login.html）、`st-logo-welcome`（public/scripts/templates/welcomePanel.html）、`st-logo-splash`（public/script.js）；把 `/img/logo.png` 的引用指到 `/img/stmd-logo.png`，关闭即还原官方引用。
- 新增上传图：`POST /custom-logo`（data URL，PNG 校验，≤16MB/≤4096px，前端 canvas 转 PNG + 最长边1024）+ `action:'reset'`；图写到 `<ST>/public/img/stmd-logo.png`（公开静态，登录页可读），首次自动从官方 logo.png 复制一份当默认；官方 logo.png 永不改。
- `GET /patches?group=logo` 返回 `customLogo:{available,custom,size,updatedAt,url}`；新能力 `logoPatches`。
- 补丁默认启用支持：meta 可写 `defaultEnabled:false`；materialize/engine 的 enabled 判定、`materialize.isEnabled`、`enabledIds` 一起改。`/patches/group` 关闭某一组改成「按当前开关对账」而不是 revertAll（关 perf/logo 不会误还原其它组）。
- 1.20.1 官方归档补收 `public/login.html`、`public/scripts/templates/welcomePanel.html`；compatibility 1.20.1 声明 32/32。

## 0.8.97 — 2026-12-21

### 1.20.1 本体性能补丁兼容性审计

- 25 个 perf 补丁逐项审计：24 个锚点/语义可直接用于 1.20.1；`chat-append-client` 因 1.20.1 新增 `newChat` 改了锚点，已改成两个两版通用的 hunk（用 `typeof newChat` 兼容 1.19.1），并排除 `newChat` 的 append；服务端 `chat-append-server` 补传 `before` 给新版 `checkChatIntegrity`、比对 inode/ctime/size、拒绝 `new_chat` 覆盖，避免 1.20.1 完整性保护被绕过。
- `chat-token-prefetch`：修掉删掉 `prompt` 后仍读 `prompt.name` 的悬空引用（1.19.1 旧 bug 一并修掉）。
- `openai-presets-lazy-client`：导出 `stmdEnsureOpenAIPreset`；新增两个 1.20.1-only 配套补丁 `openai-presets-lazy-connection-manager`、`openai-presets-lazy-shared`，在 1.20.1 新增的两处同步 `getCompletionPresetByName()` 前按需取回预设，避免 lazy 后读到 null 丢掉 custom 连接覆盖。upstream 归档补收这两个文件。
- `world-info-reuse`：启动缓存超过 5 秒就不再复用（`settings-payload-cache` 记时间戳）；修掉新建/删除/导入世界书后 `world_names` 永远拿启动旧值的问题。
- 所有本次审计的 25 个 perf 补丁 supports 增加 `1.20.1-1.20.1`；`upstream/compatibility.json` 1.20.1：声明 29 个、实测命中 29 个。新配套补丁通过 `requires` 依赖 `openai-presets-lazy-client`。
- 自测：test-originals 16 版通过；test-materialize 36/36；test-routes 20/20；1.20.1 全量打完（29 个补丁）所有目标 JS 语法检查通过。

## 0.8.96 — 2026-12-21

### /patches：超出 supports 的补丁返回 unsupported，新增 stVersion

- `listPatches()` 增加 `supported`（`meta.supports` 是否包含当前酒馆版本）；`GET /patches` 对不支持的补丁返回 `status: 'unsupported'`，优先于 runtime / 物化开关的 applied/pending 改写。
- 修复 1.20.1 上开启物化总开关后，25 个本体性能补丁（都已超支持区间，实际一个也没物化）被误报为 applied 的问题；也不再显示成 23 个已关闭 + 2 个冲突。
- `/patches` 响应增加 `stVersion`，前端用于显示「不在已审计区间」。

## 0.8.95 — 2026-12-21

### 人设头像缩图质量提到与角色卡头像同档

- `services/avatar-thumb.py`：WebP 质量 82 → 86；`/avatar-thumb` 宽度上限/默认 256 → 768（长边）。
- 配合前端 1.19.17：人设列表不再用酒馆的 96×144 缩略图，直接换成 `/avatar-thumb?w=768`；透明保留。

## 0.8.94 — 2026-12-21

### 更新撤离：摘掉头像前端注入块

- `withdrawPatchesForUpdate()` 在更新前调用 avatar 模块的 `removeFrontendScript()`，把 `public/index.html` 里的头像脚本块摘掉——它不在 materialize journal 里，不摘的话 `git checkout` 升级仍会因 index.html 有本地改动被拒。更新重启后 avatar 模块会自动重新注入。

## 0.8.93 — 2026-12-21

### iOS 专属修复：背景菜单看不见补丁 + 官方修复状态 + 1.20.1 审计

- 新增 `st-wallpaper-mobile-menu-css`（`public/css/mobile-styles.css`，1.13.5–1.20.1）：手机点背景 ⋮ 后菜单被默认 `opacity:0/visibility:hidden/scale(.9)` 藏住；补回显示。
- `st-wallpaper-mobile-menu`（`public/scripts/backgrounds.js`）支持区间延长到 1.20.1（1.20.1 仍有原 bug，两个锚点都命中）。
- `st-6250-card-replace` 加 `upstreamFixedIn: 1.20.0`：`GET /patches` 在 >=1.20.0 返回 `status: 'official-fixed'`，不再被运行模式/开关状态覆盖；supports 仍到 1.19.1。
- 官方原版归档补 1.20.0、1.20.1（13 个目标），旧版本归档补 `public/css/mobile-styles.css`；`compatibility.json` 已按精确原版重审。

## 0.8.92 — 2026-12-21

### 酒馆本体升级进度：到哪一步了

- 新增 `GET /update/tavern/progress`：读 `state/tavern-upgrade-progress.json`，返回 `step / label / index / total`；升级中旧进程也能回。
- `POST /update/tavern` 在撤离 / 启动时写 `withdraw` → `resolve` 进度；`install.sh --upgrade-tavern` 在抓取 / 检出 / 安装依赖 / 重新物化 / 重启 / 完成各写一次。
- 配合前端 1.19.12：等待重启时每秒轮询进度并显示「升级第 N/8 步：…」。

## 0.8.91 — 2026-12-21

### 更新前自动撤离：还原物化源码 + 停辅助服务

- `POST /update` 与 `POST /update/tavern` 在真正更新前自动撤离：把已物化进酒馆源码的补丁还原成原版（与升级脚本同规则：allowExternal + onlyUpstreamOriginal），并停掉 tavern-blur / tavern-maintenance / tt-bg-shrink 辅助服务；撤不干净就 409 中止更新，不带半截源码继续。
- 撤离不写 parked.json（更新还要靠当前进程的接口推进）。响应带 `withdraw`（restored / summary / services）；更新重启后前端调用 `/patches/unpark` 恢复辅助服务，再按当前补丁开关对账。
- 配合前端 1.19.11：点更新 / 升级不用再手动关「补丁总开关」。

## 0.8.90 — 2026-12-21

### 酒馆本体更新检查：告诉前端后台还在刷新 tag

- `GET /update/tavern` 新增 `tagsRefreshing`：10 分钟缓存过期时本次仍先回旧 tag，但会标记后台正在 `git ls-remote --tags`，前端据此自动再查，不用反复手动点「重新检查」。
- 配合前端 1.19.10：状态变化会重画「酒馆本体升级」面板（之前只画一次，新 tag 返回了界面也不动），点「重新检查」也有加载 / 完成反馈。

## 0.8.89 — 2026-12-20

### 更新说明带上新版本内容

- `/update/check` 在报「后端 / 前端有新版本」时，顺带返回远端 CHANGELOG 里所有比本机新的条目的标题与正文：后端 `changes`，每份前端 `frontends[].changes`。
- 只有确实有新版本时才读远端 CHANGELOG；已是最新时 `changes` 为空数组。更新弹框可以直接列出「新版本更新内容」，而不是只写会怎么更新。

## 0.8.88 — 2026-12-20

- 「检查更新」现在同时报告小美化集前端的版本：读取 git 安装的前端 `manifest.json`，与远端默认分支比较；
  返回 `frontends`（每份的 `localVersion` / `remoteVersion` / `needsUpdate`）与 `frontNeedsUpdate`。
- 后端自身补上 `remoteVersion`（`origin/main:VERSION`），前端面板可以在更新说明里写清版本变化。
- 前端是否更新按版本号比较，不按本地 git 提交数：部署时直接上传过文件的工作区也能得到正确结论。

## 0.8.87 — 2026-12-19

### 修复（酒馆已启动但返回 401/403 时，一键脚本误判「150 秒没响应」）

- 实际反馈：用户重装标准版酒馆后，一键安装走到「重启云酒馆并等待就绪」报超时；
  `systemctl restart sillytavern` 实际成功了，日志显示 webpack 编译完成、插件已加载，
  本机 `curl http://127.0.0.1:8000/` 返回 **401**（酒馆需要登录）。
- 根因：`wait_http` 只把 `2xx/3xx` 当成功（403 仅在 Docker 分支放行），收到 401/403 也继续等，直到 150 秒超时。
  收到 HTTP 4xx 恰好说明酒馆进程已经在监听，只是需要登录或有白名单；不是「没响应」。
- 现在 `wait_http` 与 Docker 的 `docker_wait_ready` 都接受 `4xx`。Linux 分支遇到 401/403 会提示
  「酒馆已重启并响应（HTTP 401：需要登录，不是失败）」；`check_capabilities` 也不再报
  「自动读取功能状态没有成功」为故障，而是说明需要登录后去「小美化集 → 测试中」查看。
- 本地验证：临时 HTTP 服务返回 401 时，旧 `wait_http` 会等待至超时；新逻辑立即返回成功（见验证记录）。

## 0.8.86 — 2026-12-18

### 新增（Docker 一键 `--with-python`：不再需要用户理解镜像/编辑 compose；重试询问改成人话）

- `oneclick-install.sh` 新增 `--with-python`：
  `curl -fsSL <脚本地址> | sudo bash -s -- --with-python`
  - Docker 官方镜像没有 Python/Pillow 时：用 `plugins/.tavern-tools-repo/docker/Dockerfile` 在宿主机
    `docker build` 出 `sillytavern-stmd:<当前 ST 版本>`（带 `ST_IMAGE` 当前版本；默认用阿里云 Alpine 镜像，可用
    `TT_ALPINE_MIRROR` 覆盖），备份主 compose（`.bak-stmd-<时间戳>`），把 `image:`（含 sillytavern 的那行）改成新 tag，
    顺手注释掉指向本地源码的 `build: ..` / `build: .` 行，按现有 compose 配置文件 `up -d --force-recreate`，
    用日志确认 `SillyTavern is listening` 且 `python3 -c import PIL` 成功，再继续原本的安装（安装器会探测到 python3）。
  - 已经有 Python/Pillow 的容器直接跳过制作；非 Docker 不支持该参数；`--uninstall` 与它互斥。
  - 不再要求小白自己理解「镜像 / build 行 / compose 文件」：失败时给出日志路径和原因；重复运行不会反复写 `build` 注释。
- `oneclick-install.sh` / `oneclick-install.ps1` 的旧版冲突重试询问改成大白话（数字 1/2）：
  「安装没成功，多半是以前装过旧版，旧文件和新文件打架了。要我先把旧版清理掉，再重新装一次吗？
  （聊天记录、角色卡、你保存的设置都不会删）输入 1 = 清理后重新装一次；输入 2 = 先不弄了，退出（默认 2）」。
  输入 1 或 y/是 继续；2/否/回车取消；输错只重问，不会误解成同意。
- 本地 WSL2 真 Docker 验证：官方 1.19.1 镜像 + 仅发布 18000:8000 的 compose，`--with-python` 一键成功后
  compose image 已改为 `sillytavern-stmd:1.19.1`、备份存在、插件桩 `TT_PYTHON=python3`、`/status` 的
  `avatar/bgShrink/dedupe` 全部 available=true、辅助服务已起。

## 0.8.85 — 2026-12-18

### 修复（Docker：宿主机 127.0.0.1:PORT 不通时不再误报启动失败）

- 实际反馈：`docker restart` 后容器日志已经显示 `SillyTavern is listening on IPv4: 0.0.0.0:8000`、`Go to: http://127.0.0.1:8000/`，
  但脚本固定去探宿主机 `127.0.0.1:8000` 180 秒没响应就判失败并退出。日志里的 `127.0.0.1` 是**容器内**地址；
  宿主机没发布这个端口、只绑了其他地址、或只走反代入口时，宿主机 127.0.0.1:PORT 本来就不可达——酒馆其实已经起来了。
- Docker 的启动等待改为 `docker_wait_ready <秒> <日志正则>`：每轮同时看宿主机 HTTP（2xx/3xx/403）与
  **本轮启动日志**（`docker logs --since 重启时间`）。HTTP 不通但日志出现 `[tavern-tools] ready` 即判成功，打印一条 ⚠ 说明
  「宿主机 127.0.0.1:PORT 无响应，可能无端口映射或走反代；请用平时访问地址」，并继续自检、不退出。
  两条都不满足 180 秒才报错；容器退出会提前失败。汇总里的「酒馆地址」在这种情况不再打印误导性的本机 URL。
- `--uninstall` 重建容器后的等待同样兼容：HTTP 不通时用本轮日志的 `SillyTavern is listening` 判成功。
- 这不会放宽对真正启动失败的判断：日志既没有 ready 也没有监听、或容器退出时仍会报错并打印最近日志。

## 0.8.84 — 2026-12-18

### 新增（Docker 一键卸载 + Docker 体检；其它脚本的 Docker 边界）

- `oneclick-install.sh` 新增 `--uninstall` / `--purge`（`--st` 可用；只支持 Docker 四目录）：
  容器内调持久仓库的 `install.mjs --uninstall`（默认保留 ROOT；`--purge` 删 ROOT）；
  移除本脚本生成的 `docker-compose.override.yml` 后用 `docker compose up -d --force-recreate` 按官方入口重建容器并等 HTTP；
  手动 entrypoint / 多 `-f` / 已有自定义 override 时不自动改 compose，只把启动钩子写成直通官方入口的壳，保证容器仍能启动。
- `install.mjs --uninstall` 安全兜底：Docker 下若原来有启动钩子（`ROOT/docker-entrypoint.sh`），删 ROOT/桩之后会写回一个
  「直通官方入口」的小壳，避免面板/CLI 卸载后容器 entrypoint 指向已删文件、下次启动失败。面板一键卸载不再会弄坏 Docker 重启。
- `oneclick-doctor.sh` 加 Docker 四目录分支（自动按挂载找容器 / `--st`）：只读检查四卷挂载、容器内酒馆版本和 Node、
  持久源码仓库、`plugins/.tavern-tools` 版本、小美化集版本、`enableServerPlugins`、Python/Pillow、辅助服务 PID、
  `[tavern-tools] ready` 日志、启动钩子/override、HTTP 状态（403 默认 whitelist 也认作有响应）。
- `oneclick-install.ps1` / `oneclick-doctor.ps1` 检测到 Docker 四目录时不再误报「没找到酒馆目录」，
  明确提示改用 WSL/Linux bash 脚本；`stmd-wizard.mjs` `detectContext` 增加 `dockerRoot`，在 Docker 宿主机上打印对应的一键安装/卸载命令。
- README Docker 章节补 `--uninstall` / `--uninstall --purge` 的 curl 命令、面板卸载后的重启说明与 Docker 体检说明。

## 0.8.83 — 2026-12-18

### 新增（Docker 自定义镜像：补 Python/Pillow，自动起辅助服务）

- 新增 `docker/Dockerfile`：基于官方 `ghcr.io/sillytavern/sillytavern:1.19.1`（可用 `--build-arg ST_IMAGE=...`
  换版本），只 `apk add --no-cache python3 py3-pillow bash`，并在构建期 `python3 -c "import PIL"` 自检。
  这样 Docker 用户也能用头像缩图、角色卡去重、背景图自动压缩、预模糊。
- `scripts/oneclick-install.sh` Docker 模式会探测容器内 `python3 -c "import PIL"`（`DOCKER_HAS_PYTHON`）：
  - 有 Python/Pillow 时提示图像能力可用；安装后自动在容器内跑 `services.sh start`，拉起维护 API :8931 / 预模糊 :8932
    （面板通过同源 `/api/plugins/tavern-tools/maintenance/*`、`/blur/*` 访问，不需要额外暴露端口）。
  - 启动钩子 `plugins/.tavern-tools/docker-entrypoint.sh` 在重建容器时除了重放补丁，也会清掉旧 PID 后
    运行 `services.sh start`（仅当有 bash + python3 + Pillow；官方镜像自动跳过）。
  - 官方镜像没有 Python 时仍给出原来的不可用说明，指向 `docker/Dockerfile`。
- README Docker 章节新增「给 Docker 镜像补 Python/Pillow」步骤：构建 tag → 改 compose 的 `image:` → `docker compose up -d`
  → 重跑一键脚本。说明背景压缩仍无 systemd 定时器，用面板「立即压缩一轮」或 `services.sh shrink`。

## 0.8.82 — 2026-12-18

### 新增（Docker 官方镜像：插件识别 Docker + 重建容器自动恢复已启用补丁）

- `tavern-tools` 识别 Docker 运行时：优先认 `install.mjs` 写进插件桩的 `TT_DOCKER=1`，兜底看 `/.dockerenv` /
  `/proc/1/cgroup`。Docker 下 `CAN_MANAGE_SERVICES` / `CAN_SELF_UPDATE` 一律为 false（即使镜像里碰巧有
  `/etc/systemd/system`）；`/status` 与 `/env` 都带 `docker: true`。
- `/status` 的 `selfUpdate` / `tavernUpdate` / `control` 在 Docker 下给 Docker 专属原因（重跑宿主机一键脚本、
  `docker restart`、更新镜像），不再说「请 git pull / 手动重启酒馆」；直接调 `/update/check`、`/update`、
  `/update/tavern` 的 409 文案也同步。`park` 的 hint 也改成 Docker 重启提示。
- 增加 Python+Pillow 探测（`spawnSync(PY, ['-c','import PIL'])`，进程内缓存一次）：头像能力在缺 Python/Pillow 时
  直接 `available:false` 并带原因（Docker 官方镜像默认没有 Python），不再先报可用、点进去才失败。其他平台的
  头像能力也据此更准确。`test-routes` 加 Docker 模式用例（20/20 通过）。
- `scripts/oneclick-install.sh` Docker 模式：后端源码仓库落在 `plugins` 卷
  `plugins/.tavern-tools-repo`（容器内 `/home/node/app/plugins/.tavern-tools-repo`），不再 `docker cp` 到
  `/tmp` 后删除；`.update.json` 的 `repoDir` 指向这个持久路径，面板「一键卸载后端」的 `findRepo` 能找到它。
  源码仓库位置仍在 plugins 卷里，宿主机上也能看到（便于重跑脚本更新）。
- 新增 Docker 启动钩子：安装器写 `plugins/.tavern-tools/docker-entrypoint.sh`；默认 compose 项目（单配置文件、
  官方 entrypoint、文件名为 `docker-compose.yml`/`compose.yml` 等）会自动生成
  `docker-compose.override.yml`（或对应的 override）。下次 `docker compose up -d` 重建/换镜像时，入口先按
  `state/patches.json` 的已启用开关跑 `materialize.mjs --patches materialized`，再 `exec tini -- docker-entrypoint.sh`。
  只在 `backup/materialized/journal.json` 的 `files` 非空（之前确实物化过补丁）时才重放；首次没启用过、
  「补丁总开关」关掉后（`revertAll` 清空 journal.files）或 `parked.json`（已封存）都跳过；materialize 失败只记日志，不阻塞酒馆启动。
  日志：`plugins/.tavern-tools/logs/docker-startup.log`。不可自动写 override 的情形（多个 `-f`、已有自定义 override、
  非默认 entrypoint、非 compose 容器）只提示手动加 entrypoint，不改用户的 compose 配置。
- 本地真实 Docker（WSL2 Ubuntu + 官方 `ghcr.io/sillytavern/sillytavern:1.19.1`）验证：安装、更新、重启、
  `docker compose up -d --force-recreate` 后启动钩子自动重放 `world-info.js` 补丁、`ready v0.8.82`；
  卸载 `install.mjs --uninstall --purge` 从持久源码仓库运行成功并可重新一键安装。

## 0.8.81 — 2026-12-18

### 新增（Docker 官方镜像：一键安装器适配宿主机四卷布局）

- `scripts/oneclick-install.sh` 支持官方 Docker 部署的宿主机目录：只有 `config / data / plugins / extensions`
  四个挂载卷、没有 `server.js` / `src` / `public` 时，不再误报「不是酒馆目录」。
- 自动用 `docker ps` + `docker inspect` 按挂载（`<宿主机>/config` → `/home/node/app/config`）找到正在运行的
  酒馆容器；也可以在四目录里直接运行，或 `--st /四目录路径`。多容器/找不到/容器未启动会给明确原因。
- 后端不在宿主机装：脚本把已克隆好的 `stmd-server` 用 `docker cp` 送进容器，在容器里用自带 Node 执行
  `install.mjs --st /home/node/app --root /home/node/app/plugins/.tavern-tools`。程序、补丁、回滚备份都落在
  `plugins` 卷（重建容器不丢）；插件桩在 `plugins/tavern-tools/index.mjs`；前端小美化集照旧落 `data` 卷
  （也兼容 `extensions` 全局卷）。宿主机不需要 Node / Python。
- `config/config.yaml` 的 `enableServerPlugins` 由安装器备份后打开；装完 `docker restart` 并等 HTTP 就绪，
  自检看容器日志里的 `[tavern-tools] ready`。重跑同一脚本即更新；旧版冲突时可交互选择全量重装（容器内
  `install.mjs --uninstall --purge` 再装）。
- 安装器把写入 volume 的文件属主改成容器内 `data/default-user` 的 uid/gid（PUID/PGID 模式也能写状态）。
- README 新增 Docker 章节，写明限制：官方镜像没有 Python/Pillow（头像缩图/去重/背景压缩/预模糊不可用，
  小优化集补丁等 JS 功能正常）；补丁写容器可写层，`docker restart` 保留、重建容器后回到原版，重跑脚本
  再在「小优化集」重开补丁即可。

## 0.8.80 — 2026-12-18

### 新增（性能补丁：聊天历史 token 计数并发预热，只支持 1.19.1）

- 新补丁 `chat-token-prefetch`（`public/scripts/openai.js`，改前端 → 刷新生效）：进入 chatPool 预算循环前，
  先把 `preparePrompt` 的结果算好（循环里复用同一份）；取最多 80 条候选消息的 `{role, content}`，以 **6 个一组并发**
  调用 `countTokensOpenAIAsync` 预热 tokenCache；随后循环里 `Message.createAsync` → `tokenHandler.countAsync`
  → `countTokensOpenAIAsync` 命中 cache，不再每条消息串行一个 HTTP 请求。
- Chat Completion 的所有 source 都走这一层（`main_api='openai'`；OpenAI / Claude / Gemini / DeepSeek / OpenRouter
  … 官方直连），`getTokenizerModel()` 按 source 选各自分词器。
- 只对字符串 content 预热（多模态/图片那条原样走）；若随机宏让 `preparePrompt` 两次结果不同 → cache miss →
  原逻辑照常逐条请求（只是预热白费）。失败只 `console.warn`。预算判断与 token 数语义没变（cache 存的仍是原来的 `data.token_count`）。
- 目标 openai.js 已在归档中（无需再扩）；1.19.1 审计 27 个全命中；`test-materialize` 36/36。

## 0.8.79 — 2026-12-18

### 新增（事件系统：慢监听器日志，只支持 1.19.1）

- 新补丁 `event-slow-log`（`public/lib/eventemitter.js`，改前端 → 刷新生效）：`eventSource.emit` 逐个
  `await` 监听器的循环里加 `performance.now()` 计时 —— 单个监听器 ≥50ms，或整个事件 ≥200ms →
  `console.warn` 一条（事件名、总耗时、监听器数、慢的监听器函数名 + 耗时）；同一事件 5 秒内只打一条。
- 只测量：不改变顺序、异常捕获或调度。先拿数据，再决定要不要做「通知类事件并发 + 超时」。
- 把 `public/lib/eventemitter.js` 收入了 1.19.1 原版归档；supports `1.19.1-1.19.1`；
  `test-materialize` 的目标文件计数再 +1（11→12）。

## 0.8.78 — 2026-12-18

### 新增（性能补丁：聊天保存增量 —— client + server 两条，只支持 1.19.1）

- `chat-append-server`（`src/endpoints/chats.js`，改服务端 → 应用后要重启）新增 `POST /api/chats/append`：
  先核验「现有文件总行数 == appendFrom」、第一行（头）与请求完全一致，再做原来那套 integrity 检查；
  通过就 `fs.appendFileSync` 把新增消息追加到 JSONL 尾巴（+ 原有节流备份），否则 409 → 客户端退回整包保存。
- `chat-append-client`（`public/script.js`，刷新生效）：`saveChat` 记住上次成功保存的快照
  （key = 头像|文件名、总行数、头 JSON、消息 JSON）。下次「只变长、前面完全没变」且是默认保存时，
  只 POST `/api/chats/append` 发 [头 + 新增消息 + appendFrom]；成功即返回并更新快照。
  其它形态（编辑/删除/换 swipe/切聊天/别的标签页写过/带 mesId·chatData·force）/ 409 / 404 / 异常 →
  原样走旧的整包 `/api/chats/save`，成功后刷新/清空快照。快照只在内存里（刷新页面第一次仍是整包）。
- 为 chats.js 扩了 **1.19.1 原版归档**（`src/endpoints/chats.js`，来自官方 tag 82b64a4 的 git 对象）；
  两条补丁 supports 只声明 `1.19.1-1.19.1`；test-materialize 的目标数 10→11 同步更新。
- 沙盒验证：append → 200，文件 2 行→3 行，最后一行与发送消息逐字节一致；故意错 appendFrom → 409、文件不变；
  页面零 error；测完已还原 sandbox（源码 + 测试聊天文件）。

## 0.8.76 — 2026-12-18

### 新增（性能补丁：流式渲染改用 morphdom 局部更新）

- 新补丁 `stream-render-morph`（`public/script.js`，改前端 → 刷新页面生效）：流式输出每帧都把整段
  `messageFormatting` 的 HTML 用 `innerHTML=` 换掉 —— 整条消息的 DOM 节点全丢重建。现在这条流式路径改成
  morphdom：用 `cloneNode(false)` 的壳装新 HTML，再 morph 到原元素上（只动有差异的节点）；最终 DOM 与
  原来的 innerHTML 等价（同一份 formattedText）。
- 沙盒基准（20 帧递增、含强制布局）：2k 字 33→12 ms、4k 45→17 ms、8k 90→28 ms、16k 177→49 ms（2.6–3.6×）。
  文本格式化本身（messageFormatting）没动；`stream_fade_in` 分支（本来就用 morphdom）和非流式消息路径没动。
- 支持 1.16.0–1.19.1（≤1.15.0 的 import 列表写法不同，锚点不命中）；1.19.1 = 23 个全命中。

## 0.8.75 — 2026-12-18

### 新增（性能补丁：Prompt Manager 不可见时不重建 DOM）

- 新补丁 `prompt-manager-lazy-render`（`public/scripts/openai.js`，改前端 → 刷新页面生效）：
  `getChatCompletion` 每次 OpenAI 生成结束都无条件 `promptManager.render(false)` —— 整棵 Prompt Manager 的
  header/footer/列表重新 innerHTML + 重绑监听。实测该面板默认收着（`#completion_prompt_manager` 的
  `getClientRects` 长度为 0），用户根本看不见。
- 现在渲染前先看 `containerElement.getClientRects().length`：为 0 就只记 `stmdRenderPending`，不重建；
  挂一个 1.5s 的轻量轮询，一旦面板可见就补一次 `render(false)` 并让轮询自己停。可见时行为与原来一致。
- 兼容：1.12.14–1.19.1 全部归档锚点命中（1.19.1 = 22 个）；`upstream/compatibility.json` 同步。

## 0.8.74 — 2026-12-18

### 新增（性能补丁：`/api/settings/get` 服务端响应缓存）

- 新补丁 `settings-get-cache`（`src/endpoints/settings.js`，改服务端 → 应用后要重启酒馆）：
  每次 `/api/settings/get` 都把 settings.json（约 4.5 MB）+ 12 个目录（约 137 个文件）全量读盘 / 解析 / 拼包。
  现在按「文件名 + size + mtime + ctime」算签名，按用户缓存上一次 `response.send` 的 payload（最多 8 个用户，LRU）；
  签名没变就直接发回，第一次仍是完整生成，顺手存下来。
- 响应体字段一个没改，只多 `X-Stmd-Settings-Cache: hit|miss` 头方便验证；保存设置 / 预设 / 主题 / 快捷回复
  等任何会改到这些文件的操作都会让 mtime/size 变 → 自动失效。
- 没有改「预设/主题按需」两个补丁的写法：用包一层 `response.send` 收集 payload，因此同一文件上的三个补丁可以同开。
- `upstream/compatibility.json` 同步：1.12.14–1.19.1 全部锚点命中（1.19.1 = 21 个）。
- 沙盒实测（1.19.1，settings 仅 52 KB）：第一发 miss 15.4 ms，后两发 hit 7.5 / 6.8 ms；
  文件改动后签名变 → 下一次 miss 重算。云端 4.5 MB 的 settings 差距只会更大。

## 0.8.73 — 2026-12-18

### 新增（性能补丁：世界书预算逐条计 token）

- 新补丁 `wi-token-budget`（`public/scripts/world-info.js`）：世界书预算不再每进一个候选条目就把越来越长的
  `newContent` 整段发给 tokenizer，只对当前 `entry.content` 计一次、本地累加。单条内容能跨轮命中 token 缓存，
  请求体从 O(k²) 降到 O(k)。支持 1.13.3–1.19.1（14 个官方归档锚点审计全部命中）。
- 复核更正：原先怀疑「被拒条目留在 `newContent` 导致后面的条目被误拒」不成立（预算溢出后，下一轮开头就
  break/跳过，后面不再做预算判断）。这是纯性能补丁，不改判定规则（逐条求和与 BPE 切分可能差几个 token）。
- `upstream/compatibility.json` 同步（1.19.1 20 个）；`tools/test-materialize.mjs` 的「关掉一个补丁」用例
  适配同文件多补丁：改为断言 world-info-reuse 的正文消失，不再用笼统的 `[tavern-tools]`（同文件还有 `wi-token-budget`）。
- 沙盒实测：4 条 constant 首次 4 次 tokenizer 请求（改前改后一样）；禁用第 1 条后旧版再打 3 次、
  新版 0 次（其余命中缓存）；两次激活结果一致。

## 0.8.72 — 2026-12-17

### 修复（生成捕获 UTF-8 + 代理错误标记）

- `gen-capture.mjs`：chunk 用 `StringDecoder` 按 UTF-8 解码，字节流恰好在汉字中间切开时
  不再产生 `�`。
- `gen-proxy` 自己产生的错误（504 / 上游没有状态码的 502）会带 `x-tt-proxy-error: 1` 头；
  前端只对这种错误回退原地址。上游模型 / 酒馆返回的 502 原样交回，不再被当代理故障重发。
- 新增 `tools/test-gen-capture.mjs`（4 项）：SSE delta.content、Text Completion 的
  `choices[0].text`、非流式 JSON、UTF-8 跨 chunk 切分、落盘读回。
- 配套前端 **1.17.217**：text-completions 用 chat 类型捕获；quiet 生成绕过代理；
  占位 `"..."` 自动补全并同步 swipes。

## 0.8.71 — 2026-12-17

### 修复（0.8.70 升级后补丁总开关显示「后端响应不认识」）

- 0.8.70 把 `public/index.html` 里旧独立头像插件的注入地址换成了
  `/api/plugins/tavern-tools/avatar/frontend/avatar-opt.js`。有些旧 journal 的 `patchedSha1` /
  `originalSha1` 本身就包含带旧地址的 avatar 注入块 → 换地址后 `stateOf` 对不上历史哈希，
  把 `public/index.html` 误报成 `modified`，面板 `patches/mode` 就落到 `bad`（「后端响应不认识」）。
- `stateOf` 增加按旧地址（`LEGACY_AVATAR_TAG`）重建的比对：旧哈希命中 → 仍认 `patched` / `original`；
  不需要改 journal 或手工还原。真正的外部改动仍报 modified（只多两种合法的历史形态）。
- 新增回归测试 `tools/test-materialize.mjs`：旧 journal 哈希包含旧地址 avatar 块、磁盘已换成新地址时，
  仍认作已物化；改前失败，改后 35/35 通过（另 `test-routes` 19/19）。

## 0.8.70 — 2026-12-17

### 角色卡头像优化并入 tavern-tools 主插件
- 把原 `services/plugins/tavern-avatar` 独立服务器插件迁入 `services/plugins/tavern-tools/avatar/`。
  酒馆只加载 `tavern-tools` 一个服务器插件；不再需要或复制 `<ST>/plugins/tavern-avatar`，从根上消除
  “后端在、头像插件却没加载/加载顺序不同”的拆分问题。
- 新接口在主插件命名空间下：`/api/plugins/tavern-tools/avatar/status`、`avatar/check`、`avatar/rebuild`、
  `avatar/frontend/avatar-opt.js`；`capabilities.avatar` 改检查内置模块，`endpoint` 同步更新。
- `avatar/check` 发现派生图需要重建时返回 HTTP 200 + `synced:false`（不再伪装成 409 后端报错）；
  `avatar/rebuild` 临时失败也返回 200 + `ok:false` + `output`，让面板保留“重建”按钮并展示真实日志。
- 升级兼容：`install.mjs` / `install.sh` 发现旧独立插件会先整目录备份到
  `ROOT/backup/legacy-tavern-avatar/<时间戳>/` 再移除；保留已有派生图、`public/avatar-display` 链接与 Python 记录。
  安装器同步把 `index.html` 中旧 `/api/plugins/tavern-avatar/frontend/avatar-opt.js` 注入块升级到主插件新路径。
- `materialize.mjs` 写回时把旧注入 URL 规范化为主插件新 URL，并兼容旧 journal 中带旧注入块的原版哈希，
  已物化补丁的旧备份不会因为迁移丢失。
- 卸载同时清理合并版注入/派生图/符号链接，并兼容仍处于 ≤0.8.69 的旧独立安装；一键脚本与两份体检脚本检查新模块路径。
- 配套前端 **1.17.214**：检查/重建改走主插件下 `/avatar/check`、`/avatar/rebuild`，并把“未同步”显示成可操作的提示而非“后端报错”。

## 0.8.69 — 2026-12-17

### 手工改过的源码也备份重拉；每个仓库只留最新 3 份备份
- 一键脚本（Termux/Linux 与 Windows）检查本地源码仓库：有未提交改动、未跟踪文件、未推送提交或 Git 分支异常时，
  先整目录备份为 `<仓库名>.old-<时间戳>`，再重新拉取最新源码；不再因为仓库“被手工改过”直接卡住安装。
- 不完整、非 Git 的旧目录同样先备份重拉；完整且非 Git 的旧前端仍保持原样，只提示去扩展管理器更新。
- 每次运行/创建备份时按目录清理旧的自动备份，`stmd-server` 和各份前端各自只保留最新 3 份 `.old-*`；
  清理只针对自动生成的备份目录，不碰当前正在用的源码。

## 0.8.68 — 2026-12-17

### 一键脚本加入本机完整性检测（Android/Linux shell 与 Windows PowerShell 同版）
- 后端源码仓库在更新前检查：Git 仓库可用、HEAD 有效、没有缺失的已跟踪文件，并确认 `install.mjs`、`install.sh`、
  `VERSION` 和内置的 `tavern-tools` / `tavern-avatar` 入口文件齐全。发现残缺就不当正常仓库用：
  改名成 `stmd-server.old-<时间戳>` 保留，然后重新拉取最新源码。
- 拉取/更新后再次检查；若仍不完整，同样备份并重新克隆，不再继续安装半个仓库。
- 前端小美化集也检查 `manifest.json` / `bundle.js` / `style.css`：
  Git 安装不完整会自动备份并重拉最新；非 Git 且文件残缺也会重装；
  文件完整的非 Git 旧目录仍不擅自动，只提示去扩展管理器更新。
- Windows `oneclick-doctor.ps1` 与 shell 体检同样把不完整源码仓库标成错误，不再误报 `[OK]`。

## 0.8.67 — 2026-12-17

### 首次安装被中断后不会卡在半成品源码仓库
- `oneclick-doctor.sh` 不再只因存在 `.git` 就把源码库标成 `[OK]`：缺 `VERSION` 或 `install.mjs` 时明确报错，
  提示这是拉取中断留下的不完整仓库。
- `oneclick-install.sh` 遇到这种半成品仓库时，先按时间戳改名保留，再重新克隆；不再把坏仓库当成可更新仓库。
- 修复直连/镜像 `git clone` 与 `git pull` 的返回值没检查、失败仍打印“✓”的问题：两次都失败就明确报错。

## 0.8.66 — 2026-12-16

### 修复 Windows 头像插件先于 tavern-tools 加载时选错 Python
- 酒馆在 Windows 上按目录名加载插件时，`tavern-avatar` 先于 `tavern-tools`；旧逻辑此时读不到后者插件桩设置的
  `TT_PYTHON`，会退回 PATH 上的 `python3`。若那个解释器没有 Pillow，而安装器选中的 Python 有 Pillow，
  就会在启动日志出现 `[tavern-avatar] optimize failed`，派生图停留在旧状态。
- `install.mjs` / `install.sh` 现在把安装器实际选中的 Python 路径写进酒馆的
  `plugins/tavern-avatar/python-path.txt`；头像插件在没有显式环境变量时优先读它，
  旧安装没有此文件时则实测哪个候选解释器能 `import PIL`。`cli.mjs status` 复用同一选择逻辑。
- 新增 `tools/test-avatar-python.mjs`。这修复的是本地 Windows/其它插件加载顺序不固定的环境，不改变安卓已正常的选择。

## 0.8.65 — 2026-12-16

### 面板的更新 / 卸载接入最新流程
- 新增 `POST /api/plugins/tavern-tools/uninstall/preflight`：只读预检并返回可还原列表、将保留的外部文件；面板确认后才调用卸载。
- 面板卸载默认保留 ROOT 备份；只有第二次明确确认才发送 `purge:true`。无预检接口的旧后端不会被新前端误调用旧卸载入口。
- 更新/卸载前调用 `refreshControlRepo` 对比 Git 提交：干净且落后就 `git pull --ff-only` 后使用最新脚本；已经最新就直接用；
  拉取超时（30 秒）/离线时继续用现有本地脚本；仓库有未提交改动或有分叉时拒绝覆盖并说明原因。
- `install.mjs` / `install.sh` 的卸载流程优先使用源码库中的最新 `materialize.mjs` 和 `upstream` 归档，
  不会只换新脚本外壳却仍执行 ROOT 里的旧引擎。
- 新增 `POST /api/plugins/tavern-tools/patches/reconcile`，并让所有补丁路由接受 `skipExternal`；
  供面板更新重启后按当前补丁开关重新对账，冲突时逐文件 1 是 / 2 否 / 3 跳过并继续。
- 后端自更新同时快进已用 Git 安装的小美化集前端扩展；找不到 Git 安装的前端会提示去扩展管理器更新。
  网络拉取设置 30 秒超时，不会无限卡住按钮。
- 新增 `tools/test-control-sync.mjs`，扩展 `test-update-manual.mjs`；前端 1.17.203 接入预检、保留备份、
  更新后对账和 1/2/3 冲突选择，更新安装教程到 main 最新入口并加入向导说明。
- 首次迁移提示：0.8.64 及以前正在运行的旧后端代码不认识新流程，也不会同时更新前端。
  请先更新前端扩展（酒馆扩展管理器）并运行一次一键脚本/终端向导升到 0.8.65，之后面板按钮即走完整流程。

## 0.8.64 — 2026-12-16

### 澄清向导冲突选项 2 的含义
- 冲突时 **2 否** 只停止本次补丁应用：本轮不会写入任何补丁源码（同一轮之前对其它冲突选的 1/3 也不会执行），
  **已经完成的后端/前端更新不会回退**，此前已启用的补丁保持原样。
- 更新终端提示、README 与测试断言；需要回退整个更新属于另一项事务机制，本版未实现。

## 0.8.63 — 2026-12-16

### 真机交互修正：向导状态与卸载说明
- 向导状态行以前只要有已物化文件，就只显示“已物化 N 个文件”，会掩盖同时存在的外部修改；
  现在同时显示“已物化 N 个 · M 个文件需要确认（被外部改过或来源不明）”。
- 卸载预检的保留原因以前读取了不存在的字段，手机终端显示 `(undefined)`；
  现在用中文说明“已经是新版官方原版”或“被外部改过或来源不明，原样保留”。

## 0.8.62 — 2026-12-16

### 新增：小美化集助手（交互式终端向导）
- 新增 `scripts/stmd-wizard.mjs`：在酒馆目录运行 `node stmd-server/scripts/stmd-wizard.mjs`，
  按数字菜单选择 **1 安装 / 2 更新 / 3 卸载 / 0 退出**；安装/更新仍调用现有 `oneclick-install.*`，
  卸载仍调用现有 `install.mjs`/`install.sh`，不重复实现安装规则。
- 应用补丁遇到其他插件或手工改过的文件时，逐文件询问：
  **1 是**（备份后替换）、**2 否**（停止本次，零写入）、**3 跳过并继续**（这个文件原样保留，其它继续）。
  补丁引擎的 `materialize` 新增 `skipTargets`（CLI `--skip-external`），与 `replaceTargets` 共用同一套校验。
- 卸载前后都会展示预检结果；外部修改的文件会先列出并保留。向导卸载默认保留备份/归档，不自动 `--purge`。
- 升级/覆盖安装后，若此前已有启用中的补丁会自动重新对账；原来没启用时询问是否启用。

## 0.8.61 — 2026-12-16

### 真机实测修复：旧备份把 avatar 注入块算作原版
- 0.8.60 在安卓真机更新后卸载时，旧 journal 的 `public/index.html` 备份包含内置 avatar 注入块；
  官方归档不含该块，导致旧记录被安全判成 `baseline-unverified` 而中止。
  现在原版哈希比对兼容“官方原版”和“官方原版 + avatar 块”两种旧基线；恢复时仍保留当前 avatar 注入块。
- 补充对应回归：旧 journal 无代际字段、备份含 avatar 块时也能从同版官方归档恢复。

## 0.8.60 — 2026-12-16

### 基础流程：卸载 / 覆盖安装不再被外部改动卡死，原版可从归档恢复
- 新增「归属对账」：按 journal、历史补丁指纹和当前 ST 版本官方原版 SHA1 分类，只还原能证明属于我们的文件。
  卸载时新版官方原版、其他插件或手工修改**原样跳过并列出**，不再整次报 `modified-externally`；
  缺备份且同版官方归档也不可用等真错误仍中止，并且先做完整预检，**有错误时零写入**。
- 新增随程序发布的受信官方原版归档 `upstream/`：从官方标签对应提交生成，覆盖当前支持范围
  1.12.14–1.19.1 共 14 个版本的补丁目标文件，按版本与 SHA1 校验。安装器复制到 `ROOT/upstream/`；
  本机备份损坏/丢失时可据此补回。ST 被 git 直接升级成新版后，卸载跳过旧记录，不把旧原版盖回新版。
- `upstream/compatibility.json` 记录每个精确版本声明支持且实测锚点命中的补丁集合（1.12.14 6 个 → 1.19.1 19 个），
  作为发布审计报告；运行时版本闸门仍读取各补丁的 `meta.supports`，测试保证二者一致。
- journal 记录历史补丁指纹和基线版本；成功还原/跳过的项销账归档，不再阻碍重装和重复卸载。
  journal/备份整体丢失但当前文件能由官方原版 + 当前补丁**精确重算**时，也能在卸载清场时认领并恢复。
- 应用补丁遇到其他插件改过的文件改由面板明确询问：同意后先另存到 `ROOT/backup/conflicts/`，
  再从官方基线生成补丁版；拒绝则完全不写。命令行用 `--replace-external` 显式确认。
- `install.sh` 的 `run_patches` 现在把 node 的非零退出码当失败；卸载/酒馆升级分别使用
  “可跳过非我方文件”和“只跳过当前新版官方原版”的对账策略。

## 0.8.59 — 2026-12-15

### 一键安装 / 更新脚本
- 新增 `scripts/oneclick-install.sh`（Android Termux / 兼容安卓鸿蒙 / Linux 云酒馆）和
  `scripts/oneclick-install.ps1`（Windows PowerShell）。
  同一脚本自动判断首次安装还是旧版更新：自动找酒馆目录，缺 Node / Python / Pillow / Git 时自动补，
  GitHub 直连失败自动换 Git 镜像，更新/安装前端小美化集，启动酒馆并等待 HTTP 就绪，出错打印步骤、命令和日志。
- 安装器失败时会询问是否允许**卸载旧版插件并全量重新安装（含图像处理 / 头像优化插件）**；同意后调用
  官方的 `--uninstall --purge` 再重装，不同意就停下来并显示错误。
- 安卓 Termux：脚本会先停掉正在运行的酒馆，安装完成后用 `start.sh` 后台启动，并等待 `listening` 就绪。
- 安装结束会跑一次「安装后自检」：读取后端 `/status` 的 capabilities，逐项打印
  **角色卡去重 / 角色卡头像优化 / 背景图自动压缩 / 人设头像优化** 是否可用；不可用会写原因
  （例如缺 `tavern-avatar` 插件或 Pillow），并提示重跑一键脚本补装。云酒馆状态接口需要登录时只提示到面板查看。
- 新增只读「一键体检」脚本 `scripts/oneclick-doctor.sh` / `oneclick-doctor.ps1`：检查设备/系统型号、
  Node / Git / curl / npm / Python / Pillow、酒馆关键文件、两个插件、前端扩展、补丁目标、端口与后端能力、
  Termux 软件源，生成可截图报告并保存为 `$HOME/tavern-health-report.txt`。体检不改任何文件。

### 修复：部分用户一直显示「图像处理不能用」
- `tavern-avatar` 之前只认 `TT_AVATAR_PY` / `TT_AVATAR_USER`，不继承安装器写进插件桩的 `TT_PYTHON` / `TT_USER`。
  Windows 只有 `python` 没有 `python3`、或安装时用了 `--python` / `--user` 时，头像优化就会找不到 Python。
  现在会先回退到安装器识别到的 Python 和用户目录。
- `capabilities.avatar` 不可用时现在会带原因：缺少 `plugins/tavern-avatar` 时面板会直接说明，而不是只有一个「后端不可用」。

## 0.8.58 — 2026-12-15

### 修复：按文档安装后插件不生效 / Termux 依赖踩坑
- `install.mjs` / `install.sh`：安装时检查 `config.yaml` 的 `enableServerPlugins`，不是 `true` 就备份原 config 后自动改成 `true`。
  ST 1.19.1 的默认 config 是 `false`（旧 README 误写“默认就是 true”）；不打开它，插件目录根本不会被扫描。
- 安卓安装说明改为实测过的依赖流程：先 `pkg update && pkg upgrade -y`，用 `nodejs-lts`、`python`、`python-pillow`
  （不是 `pip install pillow`）；先验证 `node -v`，并写明 `libicu…not found` 的修复。
- 文档补上前提 `cd ~/SillyTavern`（或实际酒馆目录）、`--st`/`--root` 参数、错误 cwd 不会写盘；
  `git clone ... && node ...` 避免 clone 失败后接着跑安装器。
- 老用户升级必须前后端一起更新；前端通过酒馆「管理扩展 → 小美化集 → 更新」，
  默认单用户且 git 克隆时才用 `git -C data/default-user/extensions/ST-Model-Display pull --ff-only`。
  修正 Python/Pillow 依赖说明：去重只需 Python，Pillow 只影响头像缩图/背景压缩/预模糊。
- 文档补充 `bash ~/.tavern-tools/services.sh start`、Termux 保活提示，以及 HarmonyOS NEXT / 5+ 不支持安卓 APK 的边界。
- `install.mjs --help` 不再把 `import` 行一起打印。

## 0.8.57 — 2026-12-15

### 清理 + 闲置回收
- `install.sh` / `install.mjs` 升级时删除 0.8.52 已废弃的 `services/plugins/tavern-tools/code-viewer.mjs`
  （cp 只覆盖不删旧文件，云端曾残留 4KB 死文件；非高危、无功能影响）。安装命令不变。
- 后端终端会话：30 分钟没有输入/输出就自动回收（在 start / input / session 查询时按 lastActivityAt 惰性判断，
  不额外起 timer）；回收会结束该会话的 shell 和前台进程；下次发送/开始会开新会话。
  输出/输入会刷新 lastActivityAt，轮询本身不算活动。

## 0.8.56 — 2026-12-15

### Android / Termux 会话修复
- Termux 从 adb / run-as 等方式启动时 `process.env.SHELL` 可能是 `/system/bin/sh`（mksh），
  但会话启动参数用了 bash 的 `--noprofile --norc`，导致 `Unknown option --`、会话退出 1。
- 0.8.56：Termux 固定优先 `$PREFIX/bin/bash`（存在才会用）；只有 shell 文件名确实是 bash 才加 bash 专用参数；
  子进程环境 `SHELL` 改写成该 bash 路径。云端 Linux 的行为不变。

## 0.8.55 — 2026-12-15

### 修复：重启命令把自己杀掉
- 0.8.54 在酒馆进程 `exit` 时给会话进程组发 SIGTERM；但 `supervisorctl restart st:st_00`
  正在这个会话里执行，会把 supervisorctl 一起杀掉，导致旧 ST 已停、新 ST 没启动（实测 STOPPED）。
  已移除该退出清理；保留「重开会话」按钮的主动清理。酒馆退出后 stdin 管关闭，空闲 shell 会 EOF 退出。
- 重新部署后实测：从持久会话里 `supervisorctl restart st:st_00` → 502 → 约 10s 后自动恢复并显示「状态已重新获取」。

## 0.8.54 — 2026-12-15

### 后端终端升级为持久管道会话（可交互）
- 移除一次性 `POST /terminal/run`（原 120 秒超时）；新增会话接口：
  `POST /terminal/session/start`、`POST /terminal/input`、`GET /terminal/session?since=N`、`POST /terminal/session/stop`。
  一个全局会话（管理员闸门内）；POSIX 用 `bash --noprofile --norc`，Windows 用 `powershell.exe -NoLogo -NoProfile -Command -`，cwd=ST_ROOT、同一运行账号。
- 输入按文本写给 stdin（空发送 = 回车）；服务端把输入回显进输出缓冲。stdout/stderr 合并进 200K 字符环形缓冲，
  `/terminal/session?since=` 增量返回。`start` 在已有运行中会话时复用（页面刷新后可接着用）；
  `stop` 杀进程组 / Windows taskkill；酒馆进程退出时清理自己启的 shell。
- **普通管道会话，不是 PTY**：Y/n、行式输入、REPL 可用；vim/nano 等全屏 TUI 和需要 tty 的密码提示不行。
  这不是酒馆自身 console 的 stdin（那个无法安全注入）；是同一主机、同账号、同 cwd 的独立 shell。
- `/terminal/info` 增 `interactive:true, mode:"pipe-session"`，去掉一次性 timeoutMs。
- 前端 1.17.195：黑框输出区显示会话应答与输入回显；发送后增量自动刷新（约 1 秒、仅面板可见且展开时请求）；
  新增「刷新会话」「重开会话」按钮；实时后端日志新增手动/每3秒/每10秒刷新选择（默认手动）。

## 0.8.53 — 2026-12-15

### 调整
- `/log?lines=300` 原来是每个日志源各取 300 行（云端 stdout+stderr 共 600 行）。
  现在把 `lines` 均分给所有源（云端各 150 行，共最多 300 行），与界面文案「最近 300 行」一致。

## 0.8.52 — 2026-12-15

### 更正：「实时后端」= 转播酒馆控制台（开始.bat 那个黑框）的最近输出
- 之前 0.8.50/0.8.51 把它做成了源码查看器（先看 tavern-tools，再看酒馆服务器源码），理解错了。
  0.8.52 删除 `/code/list`、`/code/file` 和 `code-viewer.mjs`，新增 `GET /log?lines=300`。
- 日志来源自动识别：
  - 云端 supervisor：按 `SUPERVISOR_GROUP_NAME` 找配置里的 stdout_logfile/stderr_logfile，
    读 `/opt/1panel/tools/supervisord/log/st.out.log` / `st.err.log` 的尾部并分块展示；
  - Termux：`TT_ST_LOG`（st-ctl.sh 的合并 st.log）/ `/proc/self/fd/1`；
  - Windows：开始.bat 直接 `node server.js` 不落盘，hook stdout/stderr.write 保留加载后的内存环形缓冲
    （启动最前面几行捕获不到）；没有找到文件时用这份捕获。
- 只读、不启动子进程、不轮询；每次 GET /log 重新读磁盘。返回 `{ok,mode,text,lineCount,truncated,fetchedAt,sources,note}`。
  整个路由仍在管理员闸门后面。Windows 捕获 hook 在插件模块加载时安装，不改变原本的控制台输出。

## 0.8.51 — 2026-12-15

### 修正：「实时后端」应查看酒馆本身的服务端源码
- 0.8.50 的只读源码查看读错了对象（读成了 tavern-tools 的安装目录）。
  0.8.51 起 `GET /code/list`、`GET /code/file` 读的是 **ST_ROOT（SillyTavern 安装目录）**里的服务端源码：
  顶层 `server.js` / `plugins.js` / `recover.js` / `package.json` / `webpack.config.js` / `index.d.ts` / `README.md` / 启动脚本，
  以及 `src/**`。不含 `data/`、`config.yaml`、secrets，也不含 `public/` 前端。
- `/code/list` 响应增加 `scope:"sillytavern"` 和 `stVersion`；仍每次从磁盘读、只读、白名单 + 拒绝 `..`/符号链接逃逸。
  整个 API 继续要求管理员账户。

## 0.8.50 — 2026-12-15

### 新增：实时后端（只读源码查看器）
- `GET /api/plugins/tavern-tools/code/list`：列出安装目录 `ROOT` 下当前在跑的后端源码文件（services / boot / patches / tools / systemd / nginx + 顶层 README/VERSION/deploy.sh）；
  跳过备份、状态、日志、缓存、generations、telemetry 等运行数据。
- `GET /api/plugins/tavern-tools/code/file?path=…`：每次从磁盘读最新内容，返回 size / mtimeMs / content（超过 300K 字符标 truncated）；
  只允许白名单目录、拒绝 `..` 路径穿越和符号链接逃逸。

### 安全：多人模式管理员校验
- `tavern-tools` 的全部 API 现在要求登录用户是管理员（`request.user.profile.admin === true`）。
  单用户 / 无账户模式使用 DEFAULT_USER（admin=true）不受影响；多人模式普通用户会收到 403 `reason:"admin-only"`。
  因为后端固定操作默认用户目录、能改源码和执行终端，不适合普通酒馆用户。
- 终端（`/terminal/*`）、一键卸载（`/uninstall`）和实时后端（`/code/*`）都在此闸门之后。

## 0.8.49 — 2026-12-15

### 新增：后端终端（黑框）
- 小优化集面板内嵌「后端终端（黑框）」：平台由后端检测，POSIX 用登录用户的 bash、Windows 用 PowerShell，
  命令在酒馆根目录执行并回显 stdout / stderr / 退出码 / 耗时。
- 后端接口：`GET /api/plugins/tavern-tools/terminal/info`（平台、shell、cwd、超时）；
  `POST /api/plugins/tavern-tools/terminal/run {command}`。同时只跑一条，120 秒超时并杀进程组，
  输出每路最多 160K 字符，超长会标 truncated。
- 安全说明：仍在酒馆登录态 + CSRF 后；等同给能登录该酒馆的人一个运行酒馆账号的 shell。
  单人自用没问题，多人 / 共享账号不要开放。前端遇到旧后端没有终端接口会自动收起入口。

## 0.8.48 — 2026-12-15

### 新功能
- **一键卸载后端**：`POST /api/plugins/tavern-tools/uninstall {purge:true}`。
  复用对应平台的安装器（systemd 用 `install.sh --uninstall --purge`，手动模式用
  `install.mjs --uninstall --purge`），还原物化补丁、停辅助服务、摘掉头像插件在 `index.html`
  与派生图的改动、删两个插件和后端安装目录后；Termux / systemd 自动重启酒馆，Windows 提示手动重启。
  小美化集前端（extensions）、角色卡和聊天数据不受影响。
- `install.mjs --uninstall` / `install.sh --uninstall` 现在都会**先还原物化补丁**，还原失败则
  中止卸载，不再留下改过的酒馆源码。命令行卸载也会走完整清理。
- README 和面板安装指引改为「已经进入酒馆根目录」前提下的三套新用户安装命令
  （云酒馆 / 安卓 Termux / Windows PowerShell），并补上旧版用户升级、卸载命令。

## 0.8.47 — 2026-12-15

### 新增
- **Termux 手动模式的酒馆本体升级**：`tavernUpdate` 在 Termux + 酒馆为 git checkout 时可用。
  `POST /update/tavern` 改走 `tavern-upgrade-worker.mjs`：还原物化补丁 → `git fetch/checkout`
  目标 tag/branch → `npm install --omit=dev` → 重跑 `install.mjs` 装回后端插件 → 新版仍在审计
  区间就重新物化 → 退出后由父进程的手动重启 helper 拉起新酒馆。非 git 的酒馆仍保持不可用并说明原因。
- 补丁总开关误报「后端响应不认识」的根因：0.8.46 让 tavern-avatar 往 `public/index.html` 注入前端
  脚本块，而补丁 journal 的 patchedSha1 是注入之前的；状态比对把这段注入当成了「被外部改过」。
  `materialize.mjs` 现在把 avatar 注入块当可叠加层：状态比对 / 重放 / 还原 / 整组物化时忽略或
  保留它，使两套功能可以先后任意顺序开启。

### 测试
- `tools/test-routes.mjs` 增加 tavernUpdate 在 Termux(git) 下的能力/闸门用例。
- 修正实测发现的两处细节：`tavernCurrent` 的 git 输出统一 trim（否则 tag 检出后
  `detached` 判断和界面显示会带换行）；升级 worker 的 5 分钟超时计时器在子进程 close 后
  `clearTimeout`，否则升级完成还要再等 5 分钟才触发酒馆重启。

## 0.8.46 — 2026-12-15

### 新增 / 适配
- **tavern-avatar 内置**：源码并入 `services/plugins/tavern-avatar/`，`install.sh` 与 `install.mjs`
  自动装到 `<酒馆>/plugins/tavern-avatar`，不再让用户单独安装。安装只覆盖代码，保留已有
  `backups/` 与派生图；`--uninstall` 先跑插件 CLI，摘掉 `public/index.html` 注入行、
  `avatar-display` 软链和派生图，再删插件目录。手动安装器会写 `.update.json` 供更新查找仓库。
- **ST 1.19.1 头像 URL**：`tavern-avatar/frontend/avatar-opt.js` 的 `cardName()` 现在同时识别
  `/thumbnail?type=avatar&file=<卡>.png`（1.19.1 角色列表的内置缩略图地址）与旧的
  `/characters/<卡>.png`；人设缩略图、表情子目录等其它 URL 不碰。`/status` 的 `displayCount`
  不再把 `.index.json` 当成派生头像。
- **Termux 手动模式的后端更新**：`selfUpdate` 在 Termux 上也可用（`CAN_SELF_UPDATE`）。
  更新检查可以找到 `~/SillyTavern/stmd-server`（`.update.json` 或 `TT_ST`）的仓库；
  `applyUpdate` 增加 `manual` 分支：`git pull --ff-only` 后跑 `node install.mjs --st … --user … --root …`，
  不走 systemd 的 `install.sh --update`。重启酒馆由 detached 小助手在旧进程退出后用同一个
  Node 重新 `node server.js`；`TT_ST_LOG` / `TT_ST_PIDFILE` 可让它接续原来的日志与 PID 文件。
  「酒馆本体升级」「服务控制」仍只给 systemd / supervisord 部署。
- 新增测试：`tools/test-avatar-frontend.mjs`（9 组 URL 匹配）、`tools/test-update-manual.mjs`
  （临时 git 裸仓库跑通 pull + 假 install.mjs 手动更新链）；`test-routes` 增加 `canSelfUpdate`
  与 `/update` 手动分支参数用例。

## 0.8.45 — 2026-12-15

### 修复（手动模式的背景压缩路径）
- 手动模式（Windows / macOS / Termux）下，主酒馆进程 spawn `bg-shrink.py` 时没有传
  `TT_BG_DIR / TT_BG_BACKUP / TT_BG_LOCK / TT_BG_SKIP`，脚本退回线上默认路径
  （`/root/SillyTavern-1.19.1/...`、`/opt/tavern-tools/...`），`/bg-shrink/status` 报 0 张，
  看不到也压不了背景。现在按 `ST_ROOT`、`TT_USER` 和安装根 `ROOT` 推导四个默认路径；
  已显式设置的环境变量仍优先，不影响 systemd / supervisord 部署。
- 新增 `tools/test-bg-shrink-env.mjs`（2 项）：用 Node 假脚本顶替 Python，真跑一次插件
  `init()` 和 `/bg-shrink/status`，断言四个默认路径与显式 env 优先；不依赖 Python/Pillow。

## 0.8.44 — 2026-12-14

### 工程（纯结构重构，运行时行为不变）
- `/status` 控制面搬进 `routes/status.mjs`：16 条 capability 的探测（脚本、python 服务、
  目录体积、补丁目录、开关状态）不再和 `init()` 挤在一个文件里。
  `index.mjs` **1226 → 970 行**（累计从 1569 降了 38%）。
- 缓存（60 秒、`cachedAgeMs`）跟着模块走：`register()` 调一次就有一份，行为与原来一致。
- 三处辅助函数（`flatFiles` / `flatMB` / `countFiles`）跟着搬走；`dirMB` 仍由 index 计算后注入，
  因为它也被别处用。
- `tools/test-routes.mjs` 补 `/status` 用例（17 组）：能力表 ≥16 项、每项 `available` 是布尔、
  不可用必须带原因（背景压缩脚本缺失 / 维护 API 不可用 / 手动模式）、有扩展目录时清理能力可用、
  第二次调用回缓存并带 `cachedAgeMs`。
- 留下的高风险段：补丁/物化/封存（约 250 行）与生成捕获（约 180 行）——要拆得先补对应的
  端到端测试，这一版不动。

## 0.8.43 — 2026-12-14

### 工程（纯结构重构，运行时行为不变）
- `index.mjs` 从 1569 行拆到 1226 行（−22%）：把边界清楚的段落搬进 `routes/`，
  每个模块导出 `register(router, ctx)`，`ctx` 只放该段真正用到的东西。
  - 新增：`routes/{health,backups,extensions,settings-cache,presets,proxy,bg-shrink,self-update}.mjs`
  - 留在 `index.mjs`：`/status` 控制面、补丁/物化/封存、酒馆升级、生成捕获、头像缩图、遥测
    —— 这些是高风险段，等有对应测试再拆
- 路由注册顺序、路径、方法、响应体、状态码、日志文案、启动期副作用位置**逐条不变**。
- 新增 `tools/test-routes.mjs`（16 组断言）：假 router 记录注册表、假 req/res 调关键分支
  （400/404/409/503 等）、`/blur` 与 `/maintenance` 用假 fetch 验证透传；
  外加一条「把插件复制到临时目录真跑 init()」的冒烟，钉死 46 条路由的注册顺序——
  `node --check` 抓不到「删了 import 但 ctx 还在引用」这类错，这条能。

## 0.8.42 — 2026-12-14

### 修复
- `gc` 的预估夹上限：`count-objects` 的 `size` 是按磁盘块算的，可能比「.git 里 pack 以外
  那部分」还大。线上就出现过「安全可省 40.66 MB」比「git 历史 39.57 MB」还大的自相矛盾，
  现在取 `min(松散对象, .git 体积 - pack 体积)`。
- `tools/test-extensions.mjs` 补两个用例：clone 出来的仓库（对象都在 pack 里）不报可省；
  只有本地 commit 的仓库要报非零、且不超过 git 目录。

## 0.8.41 — 2026-12-14

### 修复（扩展体积的预估不再拍脑袋）
- `gc` 的预计回收改成**松散对象体积**（`git count-objects -v` 的 `size`）：它一定会被压进 pack，
  实测还会顺带清掉一些不可达对象，所以这是保守下限；以前按 git 目录的 35% 估，
  156 MB 的扩展会报「预计省 51 MB」，实际约 10 MB，差 5 倍。
- `shallow`（裁历史）对**已经是浅克隆**的仓库返回 0：线上 24 个扩展里有 23 个本来就
  `depth=1`，以前照样报「可省 ~135 MB」，纯属误导。`gitInfo` 新增 `shallow` 字段（读 `.git/shallow`）。
- 新增 `estimate.safeMB` = 松散对象 + 垃圾文件，给前端「安全可省」排序用。

## 0.8.40 — 2026-12-14

### 修复
- 聊天备份清理的判重键从「只有消息条数」改成「条数 + 文件大小」。
  条数相同的两份备份，内容可能完全不同（改一个字 / 重生成一条 / 换个 swipe 都不改变条数），
  旧逻辑会把「改之前」唯一的那份当重复永久删掉。
- `tools/test-backups.mjs` 补一条用例：条数相同、大小不同 → 两份都留。

## 0.8.39 — 2026-12-13

### 新增
- `/extensions/manifest-bundle`：一次打包所有系统/全局/用户扩展的 `manifest.json`。
- Early Bridge 预取这一个 bundle，并拦截酒馆对每个 `manifest.json` 的 fetch；
  38 个独立 manifest 请求收敛成 1 个。

## 0.8.38 — 2026-12-13

### 优化
- Early Bridge 对首屏白名单扩展（ST-Model-Display / AvatarDeblur）预取 manifest 后，
  追加其 JS `modulepreload` 与 CSS `preload`，让扩展入口和酒馆核心并行下载。

## 0.8.37 — 2026-12-13

### 优化
- Early Bridge 只预取首屏白名单扩展（ST-Model-Display / AvatarDeblur）的 manifest；
  不再全量预取 38 个，避免再次抢带宽。
- 背景列表预取结果保留 10 秒，消掉酒馆启动时的第二次重复请求。

## 0.8.36 — 2026-12-13

### 回滚
- 撤回 Early Bridge 的“38 个扩展 manifest 全部预取”：实测把首屏从 ~18s 拖到 ~51s，
  并发小请求反而抢带宽；扩展 discover 仍预取，manifest 交给酒馆按需加载。

## 0.8.35 — 2026-12-13

### 优化
- Early Bridge 在拿到 `/api/extensions/discover` 后并行预取每个扩展的 `manifest.json`；
  酒馆加载扩展清单时直接命中内存，不再逐个等网络。

## 0.8.34 — 2026-12-13

### 优化
- `template-preload` 从预取 59 个模板收敛到启动实际命中的 11 个：
  wandButton / wandMenu / help / hotkeys / formatting / welcome / welcomePrompt /
  assistantNote / promptManagerHeader / promptManagerFooter / promptManagerListHeader。

## 0.8.33 — 2026-12-13

### 优化
- `template-preload` 记录实际命中的模板路径，便于收敛预取列表。

## 0.8.32 — 2026-12-13

### 新增补丁
- `template-preload`：预取 `public/scripts/templates/*.html`（59 个）并劫持模板 XHR，
  同步/异步命中内存直接返回；未命中或失败退回原生 XHR，其他 XHR 不动。

## 0.8.31 — 2026-12-13

### 优化
- Early Bridge 追加预取 `/api/groups/all` 与 `/api/extensions/discover`，继续把启动期的串行请求提前。

## 0.8.30 — 2026-12-13

### 新增补丁
- `early-bridge`：在 `script.js` 之前预取 `/csrf-token`、`/version`、设置、角色、背景，
  并拦截酒馆自己的 fetch 复用；token 也复用同一份，避免二次轮换。失败自动退回原生请求。

## 0.8.29 — 2026-12-13

### 新增补丁
- `modulepreload-core`：在 `index.html` 预载核心最长 import 链上的 32 个模块，
  冷启动时让浏览器并行发现依赖，少等几十个 RTT；不支持 `modulepreload` 的浏览器自动忽略。

## 0.8.28 — 2026-12-13

### 回滚
- 撤回未生效的 `static-cache-revalidate` 补丁：线上 ST 已经在静态中间件里用 `maxAge: '1h'`，
  锚点对不上，留着会阻塞物化；静态缓存改用 nginx 的 `/lib.js` 规则处理。
## 0.8.27 — 2026-12-13

### 新增补丁
- `static-cache-revalidate`：给 `public` 静态资源加
  `Cache-Control: public, max-age=0, stale-while-revalidate=86400`，浏览器先用旧副本秒开、
  后台验证；HTML / JSON / `user.css` 不缓存。这是启动阶段 200+ 个资源 / 24 层 import 的主要解药。

## 0.8.26 — 2026-12-13

### 优化（弱网 / 面板探测）
- `/update/tavern` 不再等官方 tag 的 `git ls-remote`：有缓存立即返回；没缓存立即返回当前版本，
  后台再查 tag（`tagsPending: true`），下一次重新检查即可看到列表。
- `tavernCurrent` 的三条本地 git 查询改成异步，避免 `spawnSync` 卡住酒馆主线程。

### 新增补丁
- `lazy-character-avatars`：角色列表头像加 `loading="lazy"` / `decoding="async"`，
  不再在首屏一次拉全部头像；滚动到列表时再按需加载。

## 0.8.25 — 2026-12-13

### 修复（后台生成恢复导致流式失效）
- `/gen-proxy` 显式给 SSE 设了 `content-type` 后，酒馆全局的 `compression()` 会把整条流缓冲到结束才吐，
  表现就是“没有逐字输出、最后一次性大放送”。流式响应现在带 `Cache-Control: no-transform` +
  `X-Accel-Buffering: no`，提前 `flushHeaders()`，并在每次写入后 `flush()`；非流式响应不受影响。
- `gen-test` 同样标记 no-transform，避免自测时复现成假象。

## 0.8.24 — 2026-12-13

### 修复（手动模式下不再有“点不动的入口”）
- `/status` 增加 `tavernUpdate` 与 `control` 能力；Windows / macOS / Termux / 无 systemd 时明确报不可用并给原因。
- 手动模式下 `GET/POST /update/check`、`/update`、`/update/tavern` 返回 409 + 说明：面板探测后会显示「不可用」，不再出现可点但必失败的按钮。
- `/patches/park` 在手动模式下返回 `restartSupported:false` 并提示手动重启；辅助服务的 stop/start 只在有 systemd 时执行。

## 0.8.23 — 2026-12-13

### 新增（Windows / macOS / 安卓 Termux / 无 systemd 的手动模式）
- 新增 `install.mjs`：不需要 root / systemd / nginx，复制程序到 `~/.tavern-tools`、写酒馆插件桩，
  并生成 `services.sh`（Linux/macOS/Termux）或 `services.ps1` + `services.cmd`（Windows）手动起停维护 API 与预模糊。
  背景压缩没有定时器，面板可触发或用 `services.sh shrink`。
- 插件桩改为带 `pathToFileURL` 的跨平台 import，并自动写入 `TT_ST` / `TT_PYTHON`：酒馆换目录启动、Windows 路径都能找到后端。
- 插件侧跨平台：Python 命令按平台探测（`TT_PYTHON` 优先）、遥测目录跟 ROOT 走、手动模式下「后端更新」标为不可用并说明原因。

### 修复（跨平台路径）
- `maintenance-api.py` 不再写死 `/root` 与 `python3`：`TT_ST` / `TT_USER` / `TT_AUTO_FLAG` 可配，子进程用当前解释器，字符目录缺失时 `/status` 返回 0 而不是 500。
- `dedupe-cards.py` 的角色目录跟随 `TT_USER`。

## 0.8.22 — 2026-12-13

### 改进（新用户安装不再挑版本 / 挑路径）
- `install.sh` 认「当前目录」是不是酒馆根（有 `server.js` + `data/`）：新用户在**任意路径、任意版本**的酒馆目录里打开终端就能装，不再只搜 `/root/SillyTavern-*`、也不再假设版本号。仓库被 clone 在酒馆目录里时也能从脚本位置认出来。
- `--st` 仍可显式指定；路径会先规范成绝对路径再写进 systemd 单元。
- README 的安装步骤改成「在酒馆目录里打开终端 → clone 到 `/opt/stmd-server` → 跑 install.sh」，并说明版本不限。

## 0.8.21 — 2026-12-13

### 优化
- 启动 3 秒后在后台预热「官方 tag」缓存：面板打开「酒馆本体升级」时不再等首次 `ls-remote`（弱网要几秒）。

## 0.8.20 — 2026-12-13

### 优化
- `GET /update/check` 的 `git fetch` 加 30 秒缓存与 single-flight：面板来回探测、连点「检查更新」不再每次都真连 GitHub；
  真正更新成功后立即让缓存失效。

## 0.8.19 — 2026-12-13

### 修复
- **背景压缩会把原图备份覆盖掉（数据不可逆）**：一张图压完仍超限时，下一轮会把压缩产物当成"原图"写进备份，真原件永久丢失；而且每轮都以 q85 重新编码，画质一代代掉。现在备份永不覆盖比它大的文件；压完不缩小 2% 就丢弃结果、保留原图；试过又压不动的文件记进 `state/bg-shrink-skip.json`（按大小+时间戳），不再反复重试。
- **手动跑 `install.sh` 必挂在 config 校验**：校验用的是 devDependency `js-yaml`，酒馆 1.19.1 的 `node_modules` 里只有 `yaml`（`npm install --omit=dev` 后 js-yaml 不存在）。结果改完 config 就 `die`，`render_systemd` / `apply_nginx` 全不执行，留下一半安装。现在优先用 `yaml`，两个都没有就只警告不退出。
- **人设头像统计恒为 0**：`/status` 读的是 `data/<user>/avatars`，酒馆实际目录是 `User Avatars`（`src/constants.js`）。0.8.18 新加的 `capabilities.personaAvatar` 因此一直报 0 张，前端的「真实统计」永远不出现。
- **升级页的官方 tag 查询会卡死酒馆主线程**：`git ls-remote` 用 `spawnSync`（超时 60s）跑在请求里，弱网时整个进程（含生成 SSE）都停。现在是异步 spawn（15s）、同一时刻只飞一个、失败缓存 2 分钟，失败原因回传给面板。
- **补丁替换会把 `$&` / `$1` 展开**：`String.replace` 的字符串替换模式会把补丁 `after` 文本里的 `$` 当捕获组展开（实测 `$&` 会变成锚点原文）。改成函数替换；酒馆源码里 `'$1'` 这类写法很常见。
- **头像缩图阻塞事件循环、还可能留坏缓存**：`/avatar-thumb` 原来在请求里 `spawnSync` 跑 Pillow（最长 20s），首屏十几张头像就是连续卡顿；Python 直接写目标文件，超时/并发会留下截断 WebP 并被 `immutable` 缓存。现在异步 spawn、同一缩图并发只转一次、先写临时文件再原子改名，0 字节缓存自动重转。
- **设置跨会话复用：新设备首屏多等一次指纹**：没有缓存时也先等 `/settings/hash`（最多 3s）才开始下载设置。现在无缓存直接下载，指纹并行算、存缓存放 `waitUntil` 后台完成。
- **备份清理会把「数不出消息数」的备份永久删**：`countMessages` 读失败返回 `-1`，旧逻辑把第二份起的 `-1` 当成「同长度的重复份」。现在 `-1` 一律保留（宁可超保留数）。
- **扩展「变浅」fetch 失败后仍清 reflog + gc**：既没变成浅克隆，又把不可达对象和回滚点删了。现在 fetch 失败就停手并如实报错。
- **`install.sh` 自动找酒馆目录可能选中备份副本**：`sort -V -r` 会把 `SillyTavern-1.19.0-backup` 排在正式目录前（挂载插件、改 config 都指到副本）。现在先排除 `*backup* / *bak* / *copy* / *old* / *changes*`。
- **头像缩图缓存只涨不降**：头像换了之后旧 mtime 的缩图永远不会再命中，却一直占盘。插件启动时清掉 30 天没动过的缩图（删了也会按需重转）。
- **预模糊缓存淘汰会误删别人的文件**：`<root>/cache` 不是 blur 独占（`bg-shrink.lock` 也在这里），原逻辑按 atime 淘汰整目录。现在只认自己生成的 `16 位 hex .jpg`，`_health` 统计同口径。

### 测试
- `tools/test-materialize.mjs` 增加「替换文本含 `$`」用例（18 项）。
- 新增 `tools/test-bg-shrink.mjs`（5 项）：压小才替换、原图备份不可被压缩版覆盖、压不动不重试、不留临时文件；没有 Python + Pillow 时自动 skip。
- 新增 `tools/test-backups.mjs`（5 项）：消息数计算、只认备份文件名、`-1` 不删、同长度去重。

## 0.8.17 — 2026-12-13

### 新增
- `GET /health`：毫秒级健康检查（不跑子进程、不读大文件），只回 `{ok, name, version, uptime}`。
  前端的「能力发现」优先打它；`/status` 会跑 python 探测，慢机器上容易超时，不该用来判断「后端在不在」。
- 能力发现顺序（前端）：`/env`（0.8.12+，便宜）→ `/health` → `/status`（兜底）；任一返回 200 即算找到。
## 0.8.16 — 2026-12-13

### 新增
- `/status` 的 capabilities 增加 `generation`（生成代理）与 `telemetry`（卡顿上报）：
  前端扩展改成「先发现能力、再决定挂不挂」，需要一份明确的能力清单，而不是靠猜版本。
  兼容性：前端对「能力字段不存在」按可用处理，所以老后端不会被误判成不可用。
## 0.8.15 — 2026-12-13

### 加固（可选依赖不再拖挂整个插件）
- `settings-fingerprint.mjs` 改成可选 import：装到一半 / 只替换了部分文件时，缺这一个文件只会关掉
  「设置跨会话复用」（`/settings/hash` 返回 503、capability 标不可用），插件其余功能照常。
  之前的静态 import 一旦缺文件，整个插件加载失败 → 面板所有功能都显示「连不上后端」。
- `/status` 的 `capabilities.settingsCache.available` 同时要求「指纹模块在 + sw.js 在」。
## 0.8.14 — 2026-12-13

### 新增（设置跨会话复用）
- `GET /settings/hash`：按当前用户算「设置响应会不会变」的内容指纹（settings.json 内容 + 各预设/主题文件内容 + 酒馆处理响应的源码 + 版本号），给浏览器的 Service Worker 做缓存校验。按内容算、不看 mtime——实测酒馆启动时 quick-reply 扩展会原样重写预设文件，按 mtime 算会让缓存永远命中不了。
- `GET /sw.js`：下发 Service Worker（带 `Service-Worker-Allowed: /`，才能控制整站并拦到第一次 settings/get）。
- `/status` 增加 `capabilities.settingsCache`。

### 修复（审计发现）
- **gen-capture 的 id 直接拼文件名**：`?id=../../..` 可读任意 .json、可覆盖、可被永久删。现在 id 只放行 `[A-Za-z0-9_-]{1,64}`，且读写删都做「路径必须在 generations/ 内」的二次校验。
- **/gen-proxy 的 timeout 是摆设**：`http.request` 的 timeout 只 emit 事件，不监听就永不销毁；上游半开时请求/SSE/捕获对象永久挂着。现在超时会销毁并结束捕获；`activeCaptures` 在结束/出错/超时后都会清掉（以前只在点停止时清，长会话里内存只涨不降）。
- **/gen-proxy 转发已解压 body 却保留 `content-encoding`**：带 gzip 的请求会被酒馆当 gzip 再解一次 → 400；现在清掉逐跳头并显式给 content-length。
- **自更新 dryRun 仍然执行 git pull**：点「预览」会真的改工作区。现在 dryRun 在 pull 之前就返回。
- **酒馆升级失败后 busy 永不复位**（面板永远显示「上一次升级还在跑」）+ 每次升级泄漏一个 fd：现在监听子进程 exit 复位并写结果，父进程关闭自己那份 fd。
- **install.sh 在 `set -o pipefail` 下会被「grep 零命中」打死**：源码是原版时 `--check` 和 `--upgrade-tavern` 直接静默退出（这是升级最常见的状态）。统一走 `count_state` 兜底。
- **install.sh 只数 `patched` 判断是否还原**：`unmanaged`/`modified` 会被当成「原版」直接去 fetch/checkout。现在三种状态都算「不是原版」并先跑 `off`（unmanaged 时 `off` 会拒绝，正好拦住升级）。
- **升级第 6 步拿 `ok:true` 当版本闸门判据**：非 strict 时闸门跳过也返回 ok:true，判据恒真。现在用 `--patches materialized --dry-run --strict`（CLI 新增 `--strict` / `--via-proxy`）。
- **safeFs 的 dryRun 是进程级开关**：一次预览会把它永久打开，之后的真实写入（清备份、遥测、捕获）全部静默空跑。现在 materialize/revertAll 用完复位。
- **journal 写失败还继续写目标文件**：会造出工具自己还原不了的 unmanaged 文件。现在 journal 记不下来就不写该文件。
- **旧「文件补丁模式」留下的改动被当成原版**（无标记、无 journal）：status 报 original、物化会把它备份成「原版」，还原后仍带着标记。现在用「文件里是否已出现某补丁的 after 文本」识别，报 modified 并拒绝物化。
- **status 的口径与 materialize 不一致**（没过滤版本闸门 / requiresProxy）：升到新版会把干净文件报成被外部改过。
- **扩展清理把删除失败吞掉还报成功**；**备份消息数整文件读进内存再 split**（几十 MB × 20 份，同步阻塞事件循环，同一进程的生成 SSE 会跟着停）——都改成如实报错 / 分块数换行。
- **/runtime-patches 在引擎缺失时 500**（降级路径没实现）：`runtimePatches?.stVersion?.()`。
- **维护 API 的 `scope` 未校验**：`../User Avatars/x.png` 能越出角色卡目录去改别的 PNG；现在只允许纯文件名。
- 新增自测 `tools/test-settings-fingerprint.mjs`（13 项）；`test-materialize.mjs` 增加 2 项（dry-run 复位、旧补丁文件识别）→ 17 项。
# 更新日志

## 0.8.13 — 2026-12-13

### 新增（自适应物化 + 分组总开关）
- 物化默认「只打已审计的补丁」：没审计过的（版本不在 supports 区间）**自动跳过**并在结果里列出，
  不再因为一个补丁没审计就整块失效；`strict` 模式仍保留整次拒绝（给需要严格时报错用）。
- 补丁可标 `requiresProxy`：只有经过本项目 nginx 反代时才参与物化（直连时跳过并在结果里列出）。
- 新增 `POST /patches/group {group, enabled}`：一组补丁一个总开关（面板「启动加速补丁」用）。
- 修 `supports` 单版本写法：`"1.19.1"` 在引擎里的语义是「>= 1.19.1」，要精确限定得写 `"1.19.1-1.19.1"`。
## 0.8.12 — 2026-12-13

### 新增（运行环境检测）
- `GET /env`：返回 `{ viaProxy }` —— 请求是否经过本项目的 nginx 反代
  （nginx 在 `location /` 里加 `proxy_set_header X-Stmd-Proxy 1`；直连 8000 没有这个头）。
- 面板据此把「仅反代可用」的功能置灰（扩展侧 `requiresProxy` / `requiresDirect`）。
## 0.8.11 — 2026-12-13

### 新增（用户头像缩图接口）
- `GET /avatar-thumb?file=<name>&w=256`：把 `User Avatars/` 里的 PNG 转成 WebP（Pillow，保留透明），
  结果缓存在 `cache/avatar-thumbs/<w>/`，缓存名带 mtime（同名覆盖自动失效）。
- 时间戳命名的原图是内容寻址 → `immutable` 长缓存；固定名（`user-default.png`）短缓存。
- 文件名只接受单段 `.png`，防目录穿越；转换失败返回 500，前端会退回原图。
## 0.8.10 — 2026-12-13

### 新增（升级到指定版本）
- `POST /update/tavern` 的 `kind:'tag'` 支持任意版本号，并在**还原物化之前**用官方 tag 列表校验：
  拼错版本号直接 `unknown-tag`，不会先把补丁还原掉再失败。
- 面板升级项改成「版本下拉 + 升级到所选版本」，另保留「升级到最新正式版」「切到 release 分支跟随」。
## 0.8.9 — 2026-12-13

### 新增（酒馆本体：检查版本 / 升级到 tag 或分支）
- `GET /update/tavern`：当前版本 / 分支 / tag / 提交 + 官方最新 tag（`git ls-remote`，10 分钟缓存）+ 上次升级记录。
- `POST /update/tavern`：`{kind:'tag', ref:'latest'|'x.y.z'}` 或 `{kind:'branch', ref:'release'}`，
  后台 detached 跑 `install.sh --upgrade-tavern --yes --tag/--branch <ref>`，最后自动重启酒馆；
  响应带 `restarting:true`，面板用既有的「等酒馆回来」逻辑。
- 为什么不是 `git pull`：这台机器是按 tag 下载的 detached HEAD，fetch refspec 只锁了那一个 tag，
  没有上游可拉。
- 顺带修 materialize CLI 的入口判断（软链路径调用时会静默不执行）。
## 0.8.7 — 2026-12-13

### 修复（物化模式下补丁列表误报「冲突」）
- 物化模式的「当前状态」只有一个真相：开关文件 `<root>/state/patches.json`。
  之前沿用「逐 hunk 猜」的算法，defer-heavy-init 改写过的块会让 parallel-startup-init 被算成
  「冲突（酒馆版本变了）」，看着像坏了其实好好的。
- 新增 `materialize.readState/isEnabled`；`/patches` 在物化模式下按开关给 applied/pending。
## 0.8.6 — 2026-12-13

### 修复（物化模式下逐个补丁的开关会绕开 journal）
- `/patches/apply`、`/patches/revert` 在物化模式下改成「改开关（state/patches.json）→ 全量重放」，
  不再直接改文件；这样关掉一个补丁不会把同文件其它补丁的改动一起弄丢，也不会让 journal 与磁盘对不上。
- `/patches` 响应新增 `materialized` 标记；`materialize.setEnabled()` 负责原子写开关文件。
## 0.8.4 — 2026-12-13

### 新增（源码物化核心）
- `services/plugins/tavern-tools/materialize.mjs`：把补丁从「运行时内存」改成「直接改磁盘源码」。
  - `materialize()` 两阶段：先算完整计划（版本闸门 / 锚点 / 是否被外部改过），全部通过才写盘；
    备份原版 → 按当前开关重放 → 原子写。同一文件多补丁全量重放，不做逐文件回滚。
  - `revertAll()`：备份**复制**回原位并校验 sha1；被外部改过的文件拒绝覆盖。
  - `status()`：每文件三态（原版 / 已物化 / 被外部改过）+ 版本闸门 + 用了哪些补丁。
  - 复用引擎的 `applyPatch`/`inRange`；新增严格模式：锚点缺失就整次拒绝，不静默跳过。
  - 文件末尾加一行 `// [stmd-patched: ids]` 标记（不带时间戳，保证幂等）。
  - 行尾按原文件写回：CRLF 检出不会因为打补丁变成整篇 LF。
  - CLI：`--patches status|materialized|off`，支持 `--dry-run` / `--only` / `--json`。
- 自测 `tools/test-materialize.mjs`：在干净 1.19.1 检出上 11 项全过。
  （实测：8 个文件 294 增 63 删；幂等；还原后 git 干净；外部改动与备份缺失都拒绝。）
## 0.8.3 — 2026-12-13

### 重构（所有落盘收进 safeFs 一层）
- 新增 `services/plugins/tavern-tools/safeFs.mjs`：原子写（tmp + rename）+ 覆盖前备份 +
  回读校验（sha1 对不上就宁可不落盘）+ 同文件串行队列 + dry-run + 删除进回收站（7 天自动清）。
- 现有写点全部收进来：
  - `gen-capture`：捕获文件、聊天索引（派生数据，不备份）、过期清理（永久删）；
  - `telemetry`：按天 JSONL 追加（写完核对尺寸）；
  - `patches`：写酒馆源码（备份 + 原子写 + 回读校验，删掉原来的 `writeAtomic`/`backupTarget`）；
  - `extensions` 清垃圾：进回收站，手滑能捞；
  - `backups` 清旧备份：永久删（目的就是腾空间）。
- 面板启动时 `pruneTrash()` 清 7 天前的回收站内容；`TT_DRY_RUN=1` 可全局空跑。
- 自测：`node tools/test-safe-fs.mjs`（10 项：原子写 / 跳过同内容 / 备份 / dry-run /
  并发排队 / 回收站 / 永久删 / 追加校验 / 过期清理）。
## 0.8.2 — 2026-12-13

### 修复（后台生成与酒馆抢同一个聊天文件）
- 服务端不再往聊天 JSONL 里追加消息：聊天文件的写入者是浏览器（酒馆保存时整份
  `writeFileAtomicSync` 重写），我们 append 的那条会被下一次保存整份覆盖，两个写者抢同一文件。
- 现在服务端只存捕获，前端回来合并进内存后统一保存一次（单一写入者）。
- 捕获保留期 10 分钟 → 24 小时（`TT_GEN_TTL_MS` 可改）：不再有「已经替你写进聊天记录」的兜底，
  服务重启/关页面后得能查回来。
- `chat -> 最新捕获 id` 的索引落盘到 `generations/index.json`（tmp+rename），重启后按聊天仍查得到。
- 清掉随 3 个生成补丁一起作废的死代码：`__ttCaptureStart` / `__ttShouldAbort` / `stoppedIds`
  和三个聊天文件写入函数（这是仓库里第 2、3 个写聊天文件的地方，一并消失）。

## 0.8.1 — 2026-12-12

### 修补（面板「连不上后端」）
- /api/plugins/tavern-tools/status 加 60 秒缓存：它要跑背景压缩脚本、探维护 API、扫目录算体积，
  手机上外网往返 1 秒起，面板探测超时只有 3 秒，弱网下会一起超时（nginx 记 499）→ 面板显示「连不上后端」。
  现在第二次调用直接回缓存（带 cachedAgeMs）。
- 维护 API 探测超时 1.5 s → 0.8 s，减少 /status 首次调用的等待。
## 0.8.0 — 2026-12-12

### 新增（启动加速：补丁分组 + 预设按需加载）
- 补丁支持分组：patches/ios（修 bug）与 patches/perf（性能优化，**默认一个都不应用**），
  /patches?group=perf 可单独列；补丁 meta 加 `restart`，改服务端文件的补丁会提示「要重启酒馆」。
- 新增只读路由 `GET /api/plugins/tavern-tools/preset?name=<预设名>`：只读单个 OpenAI 预设文件，
  只接受纯文件名（防目录穿越）。配合下面两个补丁，启动时不再把 45 个预设（约 20 MB）全发给浏览器。
- 新补丁 `openai-presets-lazy-server`（src/endpoints/settings.js，需要重启）：
  /api/settings/get 只下发「当前选中」的预设，其余位置置 null（下标与名字仍对齐）。
- 新补丁 `openai-presets-lazy-client`（public/scripts/openai.js）：
  解析容忍 null；切换 / 导出 / 保存覆盖 / 导入覆盖时按名字向插件取单个预设。
- 版本号按规则进第二位（新增主要功能）。
## 0.7.6 — 2026-12-12

### 文档（交接文档整体修订）
- 补全环境事实：1Panel 的 supervisord（`st.ini`，`startsecs=3`）、真实日志路径
  `/opt/1panel/tools/supervisord/log/st.out.log`，「插件加载失败」该看哪里。
- 新增「怎么在不碰云端的前提下验证」：沙盒（8001）、Playwright 模板、SSH 助手脚本用法。
- 部署方式改为「面板按钮优先，SSH 兜底」，并强调 `--st/--user` 必须传（0.7.4 的坑）。
- 一键反代降级为**低优先级**：去重与预模糊已改插件转发，反代不再是功能前提。
- 更新现状数字与版本（0.7.5 / 1.16.10 / App 0.8(58)）。

## 0.7.5 — 2026-12-12

### 加固
- `applyUpdate` 增加参数守卫：调用方漏传酒馆目录时直接返回 `st-root-missing`，
  而不是让 `dryRun` 悄悄变 true（点了「更新」却什么都没做，最难查的一类）。

## 0.7.4 — 2026-12-12

### 修复（后端更新一直失败）
- 现象：面板点「立即更新」一律返回 500、显示「后端错误」。
- 原因：`selfupdate.mjs` 调 `install.sh --update` 时没传 `--st` / `--user`，
  `--update` 分支里这两个变量为空，install.sh 报 `--st 需要路径` 直接退出。
- 修法：更新时显式传 `--st <酒馆目录> --user <用户目录>`；install.sh 的 `do_update` 里也加兜底
  （没传就自己 `detect_st`）。

## 0.7.3 — 2026-12-12

### 加固
- `--uninstall` 现在会明确提示两处「留在酒馆里的痕迹」：
  - iOS 补丁还在 `public/` 里（升级酒馆前先还原，否则 `git pull` 可能被本地改动拦住）；
  - `config.yaml` 的 `numberOfBackups` 仍是安装时改的值，并给出还原用的备份路径。


## 0.7.2 — 2026-12-12

### 加固（卸载/误删不再伤酒馆）
- 酒馆侧的插件挂载从**软链**改成**桩插件**：桩里 `import("/opt/tavern-tools/...")` 包在 try 里。
  - 以前若 `/opt/tavern-tools` 被直接删掉（没走 uninstall），`plugins/tavern-tools` 成为坏软链；
    实测酒馆的插件加载循环会整体抛错（`Plugin loading failed.`），**排在它后面的插件一起被跳过**。
  - 现在只会打一行警告，酒馆和其他插件照常启动。
- `--uninstall` 对应改成删整个桩目录（`rm -rf`）。

## 0.7.1 — 2026-12-12

### 文档
- `docs/api.md` 增加「4.5 直连也能用的两条转发路由」。
- 交接文档的依赖表更新：去重与预模糊改走插件转发后，**8000 直连也可用**；
  旧 nginx 路径保留兼容。

## 0.7.0 — 2026-12-12

### 新增（直连也能用）
- 把两条原先只存在于 nginx 的路由搬进插件，**直连 8000 也能用**，反代只剩「域名 + 证书」的用途：
  - `GET /api/plugins/tavern-tools/blur/*` → 本机 8932（预模糊图；带 7 天缓存头）；
  - `/api/plugins/tavern-tools/maintenance/*` → 本机 8931（去重 API；方法/请求体/响应原样转发）。
- 能力声明里 dedupe 的 `endpoint` 改为插件路径，另留 `directEndpoint` 记录旧的 nginx 路径。

## 0.6.6 — 2026-12-12

### 文档
- 交接文档补「§1.5 网络依赖」：哪些路由由酒馆插件服务（8000 直连可用）、哪些是 nginx location
  （`/tt-maintenance/`、`/tt-blur-<token>/`，直连时 404），并写明写网络代码的五条规矩。
- 更新现状：角色卡去重只保留在扩展里，iOS App 的维护入口已移除（App 提交 `98b38a2`）。

## 0.6.5 — 2026-12-12

### 文档
- 新增 `docs/handoff-启动速度与反代.md`：给接手「启动速度优化 + 一键反代」的人看的交接文档。
  含环境事实、实测基线（服务端 3.4s / 前端 2.5MB）、优化候选与风险、改代码规矩、
  一键反代的设计与坑、历史踩坑清单、验收清单。

## 0.6.4 — 2026-12-12

### 文档
- 新增 `docs/api.md`：列出所有接口的字段与语义（前后端契约），
  明确「改字段名 = 破坏契约」，以及 avatar 小图/大图、补丁状态、自更新流程的约定。

## 0.6.3 — 2026-12-12

### 修复
- avatar 能力里 `displayMB` / `displayCount` 之前算的是 `big/` 子目录（大图），
  而角色列表实际加载的是 `avatar-display/` 下的直属小图。改为分别统计：
  小图 `displayMB/displayCount`、大图 `bigMB/bigCount`，避免「除零」和算错效果。

## 0.6.2 — 2026-12-12

### 新增
- `/status` 的 avatar 能力补充效果数据：`cardsMB`（角色卡总体积）、`cardCount`、`displayCount`、`linked`
  （符号链接是否就绪），面板可据此算出「原图 vs 派生图」差多少。

## 0.6.1 — 2026-12-12

### 新增
- `GET /bg-shrink/estimate`：在内存里真的压一遍（不落盘），返回每张的「现在 → 压缩后」体积与可省总量，
  供面板在动手前展示。
- `GET /status` 的 avatar 能力多报 `displayMB` / `bigMB`：派生图目录占多少、其中大图多少。

### 修复
- `bg-shrink.py` 不再硬依赖 `fcntl`（Windows 没有它）：有则用真文件锁，没有则退化为锁文件存在性判断。

## 0.6.0 — 2026-12-12

### 新增（iOS 专属修复）
- 酒馆前端补丁机制：`GET /patches`、`POST /patches/apply`、`POST /patches/revert`。
  - 补丁以「精确文本块 + 行尾无关匹配」存放在 `patches/ios/<id>/`；
  - 找不到原文就报 conflict，**绝不猜**；幂等；改前备份到 `backup/patches/`；
  - 只允许操作补丁 meta 里写死的 `target`，不接受请求传路径。
- 首批两个补丁：
  - `st-6250-card-replace`：iOS 上角色卡「替换/更新」没反应（上游 PR #6250）；
  - `st-wallpaper-mobile-menu`：iOS 上换壁纸菜单点不动（重命名 / 删除），
    原因是 Safari 在 click 前把焦点移到 body，blur 收菜单把点击吃掉。
- `install.sh` 会把 `patches/` 一起装到安装目录。

## 0.5.2 — 2026-12-12

### 文档
- README 补「角色卡里的 V2 / V3 是什么」：V3 多了 `assets`（媒体资源），代价是兼容性与体积；
  酒馆保存时两块内容其实一致（只差 spec 标记）；去重删 ccv3 留 chara，内容不同的卡会跳过。
- 明确自动去重**默认关闭**、由用户自己勾选。

## 0.5.1 — 2026-12-12

### 修复
- `install.sh` 更新代码后**没有重启**已在跑的服务（`enable --now` 对运行中的服务是空操作），
  导致新脚本不生效、面板上的动作打到旧逻辑上。现在会 `systemctl restart` 两个常驻服务。
- 维护 API 的脚本优先级改为「我们的副本优先」：`/opt/tavern-tools/services/helpers/` 先于
  `<酒馆>/tools/`（后者是早期手工拷的旧副本，永远不会跟着升级）。
- blur 前缀：安装时若没有 `.blur-token`，先尝试沿用 nginx 站点里已有的 `/tt-blur-<token>/`，
  实在没有才新生成——避免重装后 App 里的常量对不上。

## 0.5.0 — 2026-12-12

### 新增
- 角色卡去重支持「先对比、再清理」：
  - `dedupe-cards.py --classify`：把卡分成「内容完全相同 / 内容不同 / 只有一份 / 解析失败」四类，输出 JSON；
  - 清理时**只动内容完全相同的**，内容不同的直接跳过并在结果里列出来，留待后续单独处理；
  - `/tt-maintenance/dedupe` 支持 `{compare: true}` 分类模式，并把脚本 JSON 解析成结构化 `report` 返回。
- `maintenance-api.py` 不再写死脚本路径：`TT_DEDUPE` → `<酒馆>/tools/dedupe-cards.py` → `/opt/tavern-tools/services/helpers/`，三处任一存在即可。

### 修复
- 插件安装根目录改为「往上找 VERSION 文件」，不再依赖固定目录层级（服务器上的 `services/tavern-tools-plugin` 布局之前会算错，导致版本显示为空、bg-shrink 误报找不到脚本）。

## 0.4.1 — 2026-12-12

### 修复 / 补强
- `install.sh --update` 之前会丢掉 `--no-nginx` / `--no-config`，导致面板上的「后端更新」可能顺手重写 nginx 站点与酒馆 config。现在参数会透传。
- 自更新支持 `restart: true`：更新完**先把响应发出去**，再自动重启酒馆
  （识别 supervisord / systemd；识别不到就明确提示手动重启）。

## 0.4.0 — 2026-12-12

### 新增
- 后端自更新：`GET /update/check`、`POST /update`（默认 dryRun）。
  - 找仓库的顺序：`TT_REPO_DIR` → 安装时写入的 `/opt/tavern-tools/.update.json` → `/opt/stmd-server` 等常见位置；
  - 找不到就**自动克隆**到 `/opt/stmd-server`（首次自举）；
  - 更新动作 = `git pull --ff-only` + `install.sh --update --no-nginx --no-config`（不动 nginx 与酒馆配置）；
  - 返回 `needsRestart: true`——插件代码在酒馆进程里，必须重启酒馆才生效。
- `install.sh` 会写 `.update.json`（仓库路径 / 版本 / 安装时间），供自更新定位仓库。
- 控制面新增 capability `selfUpdate`。

## 0.3.1 — 2026-12-12

### 修复
- `GET /extensions` 不再列出酒馆**内置**扩展（assets / gallery / expressions 等）：
  全局目录只列 git 仓库（真正的第三方），用户目录照旧全列。
  内置扩展不是清理对象，列出来只会诱导误操作。

## 0.3.0 — 2026-12-12

### 新增
- 扩展体积清理接口：`GET /extensions`、`POST /extensions/scan`、`POST /extensions/clean`。
  - 按类别统计：源码 / `.git` 历史 / `node_modules`、`__pycache__` 等 / 垃圾文件；
  - 清理动作：`gc`（安全）、`junk`（安全）、`nodeModules`（谨慎）、`shallow`（危险）；
  - 全部支持 `dryRun`，默认 true；路径白名单校验，只操作扩展根目录下的子目录。
- 控制面新增 capability `extClean`。

## 0.2.0 — 2026-12-12

### 新增
- **聊天备份清理**：`GET /backups/status`、`POST /backups/prune`（`dryRun` 默认 true）。
  每个聊天保留**最新 5 个不同长度**的备份；同长度只留最新一份；永远保留最新一份；只处理 30 秒前的文件。
- `install.sh` 会调整酒馆的备份配置：`numberOfBackups` 5→20（给清理器留"原料"）、`maxTotalBackups` 50→200。
  改前备份、改后用酒馆自带 `js-yaml` 校验，解析失败自动还原；`--no-config` 可跳过。
- 控制面新增 capability `backupPrune`。

### 变更
- `capabilities.bgShrink` 的 `available` 改为「脚本真能跑」才算可用（并带失败原因），
  不再只看文件是否存在——Windows 上缺 `fcntl` 这种情况会被误报成可用。
- 版本号从 `VERSION` 文件读，找不到时回退到插件目录，非标准布局也能报版本。

## 0.1.0 — 2026-12-12

首个可安装版本。把原先散落在服务器上、手工维护的几套脚本收成一个仓库 + 一个安装脚本。

### 新增
- `install.sh`：`--check` / `--dry-run` / `--uninstall` / `--update`，幂等；
  nginx 片段带标记，改前备份、`nginx -t` 失败自动还原。
- 控制面插件 `tavern-tools`：`GET /api/plugins/tavern-tools/status` 一次返回所有能力
  （`capabilities.dedupe/avatar/bgShrink`，各带 `available` / `version` / `endpoint`）。
- 背景压缩加 `--json`，给控制面用；原有的人读表格不变。
- systemd 与 nginx 配置改为模板（`__ROOT__` / `__ST__` / `__USER__` / `__BLUR_TOKEN__`），
  不再把 `/root/SillyTavern-1.19.1` 这类路径写死。

### 变更
- 去掉旧的 `/avatar-display/` nginx 别名：头像现在由 `tavern-avatar` 插件自己建
  `public/avatar-display` 软链，不需要 nginx 参与。
- blur 前缀改为安装时生成并落盘 `/opt/tavern-tools/.blur-token`，不再依赖 README 里的默认值。

### 待办（0.2）
- 把 `/tt-maintenance/` 并进插件（`/api/plugins/tavern-tools/dedupe/*`），
  这样新装的人完全不用碰 nginx。
- 前端切到 capabilities 探测（现在 1.11.0 还是按三条独立路径探的）。
