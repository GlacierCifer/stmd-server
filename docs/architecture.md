# 接口契约与设计说明

## 一个原则

**前端只探测一个入口，后端自己说「我有什么」。**

早期是「每个功能一条探测路径」（去重探 `/tt-maintenance/`、头像探 `tavern-avatar`、
背景压缩探 `tavern-tools`）。功能一多就散：前端要知道每条路径，而且每加一个功能就多一次请求。

现在改成：

```
GET /api/plugins/tavern-tools/status
{
  "ok": true,
  "name": "tavern-tools",
  "version": "0.1.0",
  "capabilities": {
    "bgShrink": { "available": true,  "version": "0.1.0", "endpoint": "/api/plugins/tavern-tools/bg-shrink", "label": "背景图自动压缩" },
    "dedupe":   { "available": true,  "version": "0.1.0", "endpoint": "/tt-maintenance", "label": "角色卡去重", "stats": { "cards": 107, "totalMB": 82.3 } },
    "avatar":   { "available": true,  "version": "0.8.70", "endpoint": "/api/plugins/tavern-tools/avatar", "label": "角色卡头像优化" }
  }
}
```

前端拿到之后，每个能力要么亮、要么置灰；置灰时把 `reason` 显示出来（可选）。

### 版本规则

- 顶层 `version` 是后端整体版本（等同仓库 `VERSION`）。
- 每个能力也带自己的 `version`，方便某个能力单独特化。
- 前端声明「最低后端版本」；低于它就把对应条目显示成「后端版本过旧」，而不是一片灰。

## 现有能力的实现

| 能力 | 探测方式 | 写操作 |
|---|---|---|
| `bgShrink` | 检查 `services/bg-shrink.py` 是否存在 | `POST /api/plugins/tavern-tools/bg-shrink/run`，`dryRun` 默认 true |
| `dedupe` | 请求本机 `http://127.0.0.1:8931/status` | 走 `/tt-maintenance/dedupe`（0.2 会并入插件） |
| `avatar` | 检查主插件内部 `services/plugins/tavern-tools/avatar/index.mjs` 是否存在 | 由主插件内部的 `/api/plugins/tavern-tools/avatar/check` `/rebuild` 提供；v0.8.70 起不再依赖独立头像插件 |

## 新增一个能力的步骤

1. `services/plugins/tavern-tools/index.mjs`
   - 在 `/status` 的 `capabilities` 里加一条（`available` / `version` / `endpoint` / `label`）；
   - 加对应的 `router.get` / `router.post`；
   - 脚本调用一律 `spawn(解释器, [脚本, 固定参数])`，不要拼 shell、不要把请求参数当路径。
2. 前端 `BETA_FEATURES` 加一条，`probePath` 指向 `/api/plugins/tavern-tools/status`，
   `interpret` 里读 `capabilities.<id>.available`。
3. 在 `README.md` 的能力表里加一行。

## 安全边界

- **同源**：所有接口在 `/api/plugins/` 下，走酒馆自己的登录态与 CSRF；不开第二套证书/密码。
- **只听本机**：python 服务绑 `127.0.0.1`，外网经 nginx。
- **写操作默认只读**：能写盘的动作（压缩、去重）都先给 dry-run；同一时间只允许一个任务。
- **超时**：脚本 5 分钟强制结束，避免卡死 node 主线程。
- **不落凭据**：仓库里没有密码、没有 token；blur 前缀安装时生成。

## 迁移计划

0.2 把维护 API 并进插件后：

- 新人安装不再需要 nginx 片段（除了 blur 那条）
- 去重不再有两套认证（插件走酒馆登录态）
- 前端那次探测可以少一条 HTTP 往返

在此之前，两条路径并存，`/tt-maintenance/` 继续可用。
