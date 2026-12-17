# 接口契约

前后端靠 JSON 字段名对话，这里列清楚每个接口的字段。**改字段名 = 破坏契约**，
要么同步改前端（`ST-Model-Display/modules/beta/features.js` 里的 `interpret` / `effect` / `formatResult`），
要么加新字段、保留旧字段。

插件挂载点：`/api/plugins/tavern-tools`。所有 POST 都用酒馆的 CSRF 头（`X-CSRF-Token`）。

---

## 1. 能力总览

### `GET /status`

```json
{
  "ok": true,
  "name": "tavern-tools",
  "version": "0.6.4",
  "capabilities": {
    "bgShrink":    { "available": true, "endpoint": "/api/plugins/tavern-tools/bg-shrink", "label": "背景图自动压缩" },
    "dedupe":      { "available": true, "endpoint": "/tt-maintenance", "label": "角色卡去重", "stats": { "cards": 107, "withCcv3": 0, "totalMB": 80.8, "auto": false } },
    "avatar":      { "available": true, "linked": true, "displayMB": 6.7, "bigMB": 33.2, "cardsMB": 85.8,
                     "cardCount": 107, "displayCount": 108, "bigCount": 107 },
    "backupPrune": { "available": true, "keep": 5 },
    "extClean":    { "available": true },
    "selfUpdate":  { "available": true },
    "iosPatches":  { "available": true }
  }
}
```

- `available=false` 时前端显示「不可用」并置灰，不发业务请求。
- `avatar.displayMB / displayCount` 只统计 `avatar-display/` 下的**直属文件**（列表用小图）；
  `bigMB / bigCount` 统计 `avatar-display/big/`（详情页大图）。别把两者加起来当「小图」。

## 2. 背景压缩

| 接口 | 说明 |
|---|---|
| `GET /bg-shrink/status` | `{ok,total,overLimit,totalMB,maxMB,maxEdge,dir,running,lastRun}` |
| `GET /bg-shrink/estimate` | `{ok,count,beforeMB,afterMB,saveMB,rows:[{name,beforeMB,afterMB,note}]}`，在内存里真压一遍，不落盘 |
| `POST /bg-shrink/run` `{dryRun}` | `{ok,dryRun,output,lastRun}`；`dryRun` 默认 true |

## 3. 聊天备份清理

| 接口 | 说明 |
|---|---|
| `GET /backups/status` | `{ok,keep,files:[{name,sizeMB,messageCount,ageMinutes}],wouldDelete}` |
| `POST /backups/prune` `{dryRun,keep}` | `{ok,dryRun,wouldDelete,savedMB,deleted:[...]}` |

规则：保留最新 5 个**不同消息数**的备份；同消息数的旧份删除。

## 4. 扩展体积清理

| 接口 | 说明 |
|---|---|
| `GET /extensions` | `{ok,extensions:[{name,scope,isRepo}]}`，全局目录只列 git 仓库（内置扩展不列） |
| `POST /extensions/scan` `{name}` | `{ok,name,scope,totalMB,files,parts:{sourceMB,gitMB,nodeModulesMB,junkMB},junkExamples,git,estimate}` |
| `POST /extensions/clean` `{name,actions[],dryRun}` | `{ok,beforeMB,afterMB,savedMB,results:[{action,ok,detail,freedMB}]}` |

`actions` 取值：`gc`（安全）、`junk`（安全）、`nodeModules`（谨慎）、`shallow`（危险，历史不可回滚）。
`dryRun` 默认 true；`actions` 为空直接 400。

## 4.5 直连也能用的两条转发路由

原先 `/tt-maintenance/`、`/tt-blur-<token>/` 只存在于 nginx；现在插件自己转发，
**直连 8000 也能用**，反代只剩「域名 + 证书」的用途。

| 接口 | 转发到 | 说明 |
|---|---|---|
| `GET /api/plugins/tavern-tools/maintenance/*` | `127.0.0.1:8931` | 维护 API（去重）；方法/请求体/响应原样转发 |
| `GET /api/plugins/tavern-tools/blur/*` | `127.0.0.1:8932/blur/*` | 预模糊图与 `_prewarm`；带 `Cache-Control: max-age=604800` |

旧路径（nginx 直通）仍然保留，两套并存；前端用插件路径，App 的预模糊也用插件路径。

## 5. iOS 专属修复（酒馆前端补丁）

| 接口 | 说明 |
|---|---|
| `GET /patches` | `{ok,patches:[{id,title,target,upstream,why,fix,risk,hunks,status}]}` |
| `POST /patches/apply` `{id,dryRun}` | `{ok,id,direction,changedHunks,results,needsReload,hint}`；冲突时 409 + `reason:"conflict"` |
| `POST /patches/revert` `{id,dryRun}` | 同上 |

`status`：`applied` / `pending` / `partial` / `conflict` / `missing`（目标文件不存在）。
匹配是「精确文本块 + 行尾无关」；找不到原文只报冲突，不改文件；改前备份到 `backup/patches/`。

源码物化模式（`/patches/group`、`/patches/mode`、`/patches/apply`、`/patches/unpark` 等）遇到
不是当前版本官方原版、也不是我们补丁版的文件时返回 409，并带
`conflicts:[{target,action:"required"}]`；此时预检失败、没有写任何源码。只有请求体显式带
`replaceExternal:[目标]` 才先另存 `ROOT/backup/conflicts/` 快照，再从校验过的官方原版生成补丁版。
`skipExternal:[目标]` 让这些冲突文件原样保留、其它正常文件继续物化。前端逐文件询问 **1 是 / 2 否 / 3 跳过并继续**；
选 2 不重试、本轮不写任何补丁源码。

`POST /patches/reconcile` `{dryRun?,replaceExternal?,skipExternal?}`：更新后按当前已启用的补丁重新对账；
返回与物化接口相同的 `changed` / `skippedExternal` / `conflicts` / `errors`，成功 200、需确认或真错误 409。

## 6. 后端自更新

| 接口 | 说明 |
|---|---|
| `GET /update/check` | `{ok,local,repo,repoFrom,repoVersion,head,originHead,behindCommits,needsUpdate,needsBootstrap}` |
| `POST /update` `{dryRun,restart}` | `{ok,before,after,steps:[...],frontends:{found,failed},needsRestart,restarting?,hint}` |

- 找仓库：`TT_REPO_DIR` → `/opt/tavern-tools/.update.json` 的 `repoDir` → `/opt/stmd-server` 等常见位置；找不到就克隆到 `/opt/stmd-server`。
- 更新动作：`git pull --ff-only`（网络超时 30 秒）+ `install.sh --update --no-nginx --no-config`（Termux 手动模式用 `install.mjs`）
  + 同时快进已用 Git 安装的小美化集前端扩展；非 Git 的前端留给酒馆扩展管理器更新。
- 更新重启后，前端仅在更新前已有物化补丁时调用 `POST /patches/reconcile`，冲突按 1/2/3 逐文件处理。
- `restart:true` 时**先回响应**再重启酒馆（supervisord / systemd，识别不到就只给提示）。

### 一键卸载后端（0.8.48）

| 接口 | 说明 |
|---|---|
| `POST /api/plugins/tavern-tools/uninstall` `{purge?:true}` | 成功后 `{ok:true,uninstalled:true,restarting,purged,version}`；失败 500 `{ok:false,reason:"uninstall-failed",output}` |
| `POST /api/plugins/tavern-tools/uninstall/preflight` `{}` | 只读预检，返回 `{ok,preflight:true,dryRun:true,restored,skippedExternal,installerReady,controlSync,version}`；失败或需处理返回 409 |

服务端会等待清理脚本完成后才响应：先 `materialize.revertAll(...,{allowExternal:true})` 还原我们的物化补丁，
已是当前版本官方原版或被外部修改的文件原样跳过并报告，再调用对应平台的
`install.sh --uninstall`（systemd/云酒馆）或 `install.mjs --uninstall`（Termux/Windows）。

调用卸载前会先 `refreshControlRepo`：比较本地与远端 Git 提交，干净且落后就快进，再用最新仓库里的卸载器；
离线或拉取超时（30 秒）则继续用现有本地脚本并带 `controlSync.offline:true`；本地脏改动或分叉时返回 409，不覆盖。
2026-12-16 起两个安装器卸载时优先使用仓库中的最新 `materialize.mjs` 与 `upstream/` 归档。
面板「一键卸载后端」先调预检、列出将保留的文件，确认后默认发送 `{purge:false}` 保留备份；彻底删除还要再确认一次。
传 `purge:false` 会保留安装数据目录；面板默认发 `purge:true`。Termux 与 systemd 在响应后自动重启；
Windows 手动模式没有自动重启通道，响应里的 `restarting:false`，需要用户手动重启酒馆。
前端小美化集所在的 `data/<user>/extensions` 不归安装器管理，不会被删除。

### 后端终端（黑框，持久管道会话，0.8.54）

| 接口 | 说明 |
|---|---|
| `GET /api/plugins/tavern-tools/terminal/info` | `{ok,available,admin,platform,label,prompt,shell,cwd,interactive:true,mode:"pipe-session"}`；platform 为 `termux` / `linux` / `windows` |
| `POST /api/plugins/tavern-tools/terminal/session/start` | 开持久 shell；已有运行中则复用；返回 `{ok,exists,sessionId,running,shell,platform,cwd,startedAt,offset,text}` |
| `POST /api/plugins/tavern-tools/terminal/input` `{sessionId,data}` | 把文本原样写给 stdin（空 data = 回车）；`data` ≤20K；返回 `{ok,sessionId,running,offset}`；无会话/旧 sessionId → 409 |
| `GET /api/plugins/tavern-tools/terminal/session?since=offset` | 增量取输出 `{ok,exists,sessionId,running,text,offset,baseOffset,reset,exitCode,startedAt,endedAt}`；`since` 不合法或被截断时 `reset:true` + 全量 |
| `POST /api/plugins/tavern-tools/terminal/session/stop` | 结束当前会话（POSIX 杀进程组，Windows taskkill /T） |

一个全局会话；POSIX `bash --noprofile --norc`，Windows `powershell.exe -NoLogo -NoProfile -Command -`；cwd=ST_ROOT。
输出/错误合并进 200K 字符环形缓冲。**普通管道会话，不是 PTY**：支持 Y/n 与行式输入，不支持 vim/nano、直接读 tty 的密码提示。
这不是酒馆自身 console 的 stdin，而是同主机同账号的独立 shell。接口走酒馆登录态 + CSRF + 管理员闸门。
会话 30 分钟没有输入/输出会被回收（`lastActivityAt`，在下次 start/input/session 请求时惰性判断；轮询不算活动）；
回收后 `/terminal/session` 返回 `exists:false`，再发送会新建会话。

### 实时后端（转播酒馆控制台日志，0.8.52）

| 接口 | 说明 |
|---|---|
| `GET /api/plugins/tavern-tools/log?lines=300` | `{ok,mode,text,lineCount,lineLimit,truncated,fetchedAt,sources,note}`；`lines` 1–1000，默认 300 |

不是源码查看器：读的是酒馆控制台（开始.bat 黑框）的最近输出。云端读 supervisor 的 stdout/stderr 日志文件末尾，
Termux 读 `TT_ST_LOG` 的合并 st.log，Windows 用 stdout/stderr.write 捕获（只能从插件加载后开始，启动最前面几行看不到）。
只读、每次请求重新读；前端可选默认手动或 3 秒 / 10 秒轮询。**0.8.50 起整个 tavern-tools API 仅管理员账户可用**（`request.user.profile.admin === true`），
单用户模式默认用户是 admin 不受影响，多人模式的普通账户会 403 `admin-only`。

## 7. 维护 API（独立 Python 服务，nginx `/tt-maintenance/`）

| 接口 | 说明 |
|---|---|
| `GET /status` | `{cards,withCcv3,totalMB,auto}` |
| `POST /auto` `{enabled}` | `{auto}`；写 `/root/.tavern-dedupe-auto` 标记文件 |
| `POST /dedupe` `{compare}` | `{ok,report:{mode:"classify",cards,identical,different,single,invalid,differentCards:[{name,diffKeys}]}}` |
| `POST /dedupe` `{keep,scope,dry}` | `{ok,report:{mode:"applied"\|"dry-run",deduped,skippedDifferentCount,savedMB}}` |

只处理「chara 与 ccv3 去掉 spec 后内容完全相同」的卡；内容不同的跳过。

## 8. 角色卡头像优化（v0.8.70 起并入 `tavern-tools` 主插件）

| 接口 | 说明 |
|---|---|
| `GET /api/plugins/tavern-tools/avatar/status` | `{ok,cards,display,big,linked,lastRun}` |
| `GET /api/plugins/tavern-tools/avatar/check` | `{ok,synced,output}`；同步一致/发现需要重建都返回 200（`synced:false`），真正运行失败才 500 |
| `POST /api/plugins/tavern-tools/avatar/rebuild` | `{ok,output}`；重建失败也保留 HTTP 200 + `ok:false`，避免临时的可重试失败被界面误判成整个后端报错 |
| `GET /api/plugins/tavern-tools/avatar/frontend/avatar-opt.js` | 注入 `public/index.html` 的前端显示脚本 |

体积累加由 `tavern-tools` 的 `/status` 负责，头像模块只报数量。能力表 `capabilities.avatar` 现在检查主插件内部的
`avatar/index.mjs` 是否存在（不再检查 `<ST>/plugins/tavern-avatar`），`endpoint` 为 `/api/plugins/tavern-tools/avatar`。

从 ≤0.8.69 升级：`install.mjs` / `install.sh` 会把旧 `<ST>/plugins/tavern-avatar` 整目录移动到
`ROOT/backup/legacy-tavern-avatar/<时间戳>/` 后移除；保留 `data/<用户>/avatar-display` 和 `public/avatar-display`，
并把 `index.html` 里旧的 `/api/plugins/tavern-avatar/frontend/avatar-opt.js` 注入块改写成新路径。
物化引擎也能识别旧备份里的旧 URL，写回时规范化为新 URL。旧命令 `ST/plugins/tavern-avatar/cli.mjs` 在升级后不再存在，
新入口是 `ROOT/services/plugins/tavern-tools/avatar/cli.mjs status --st <酒馆目录>`。

1.19.1 起酒馆角色列表使用 `/thumbnail?type=avatar&file=<卡>.png`（内置缩略图）；插件注入的
`frontend/avatar-opt.js` 同时识别这种 URL 与旧的 `/characters/<卡>.png`，把它们换到
`/avatar-display/<卡>.jpg`（大图层走 `big/<卡>.webp`）。

## 附录：设置跨会话复用（0.8.14）

### `GET /settings/hash`
给浏览器端 Service Worker 做缓存校验：返回「当前用户的设置响应内容指纹」。

```json
{ "ok": true, "version": "0.8.14", "format": "stmd-settings-fp-1",
  "hash": "298ef4de…", "stVersion": "1.19.1", "handler": "8b1ba7cd…", "config": "0f3a…",
  "files": 480, "dirs": [{ "key": "themes", "count": 140 }], "at": 1797138209612 }
```

- 覆盖：`settings.json` 内容 + 各预设/主题文件内容（世界书只看文件名）+ `src/endpoints/settings.js` + `config.yaml` + 酒馆版本。
- 按**请求用户**算（`request.user.directories`），多用户各算各的；响应体里不带服务器绝对路径。
- **不可漏报**：漏报会让客户端拿旧设置去覆盖磁盘。改了算法或覆盖范围就把 `FORMAT` 加一，旧缓存会自动失效。

### `GET /sw.js`
下发 Service Worker 脚本，响应头必须包含 `Service-Worker-Allowed: /`（否则只能控制 `/api/plugins/tavern-tools/` 这一层，
拦不到 `/api/settings/get`）与 `Cache-Control: no-cache`。
需要 https（自签证书必须被浏览器信任，只点过「继续访问」的证书例外在部分 Chrome 版本上仍会拒绝注册 SW）。
