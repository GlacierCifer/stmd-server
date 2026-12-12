# 交接：启动速度优化 + 一键反代

> 写给下一个窗口/下一位接手的人。读完这份再动代码。
> 目标地区：竺笋的云酒馆（单实例、root、supervisord 托管）。
> 最后更新：2026-12-12，stmd-server 0.6.4 / 扩展 1.16.6。

---

## 0. 先看这里：两个任务不是一回事

| 任务 | 实际瓶颈 | 现状数据 |
|---|---|---|
| A. 启动速度 | **服务端 3.4 秒，不是瓶颈**；慢在**浏览器冷载**（约 2.5 MB JS + 16 个扩展） | 见 §3 |
| B. 一键反代 | 目前 nginx 是手工改的，没有幂等、无法回滚、没有面板入口 | 见 §6 |

**所以先量再改**：如果目标是「打开酒馆快」，改后端启动几乎没用；如果目标是「重启后能快点回来」，那就 3.4 秒，空间很小。

---

## 1. 环境事实（不要猜，这就是现状）

| 项 | 值 |
|---|---|
| 酒馆 | 1.19.1，`/root/SillyTavern-1.19.1`，node v22.23.4 |
| 进程管理 | **supervisord**，程序名 `st:st_00`，`startsecs=3`，autostart |
| ST 监听 | `0.0.0.0:8000`，**TLS 直连**（nginx 反代到 `https://127.0.0.1:8000`，`proxy_ssl_verify off`） |
| nginx | `/etc/nginx/sites-available/tavern` → `listen 8443 ssl http2` |
| 维护 API | `127.0.0.1:8931`，systemd `tavern-maintenance.service`，nginx 前缀 `/tt-maintenance/` |
| 预模糊 | `127.0.0.1:8932`，systemd `tavern-blur.service`，nginx 前缀 `/tt-blur-7d3f9a1c2b/`（**不走 basic auth**） |
| 背景压缩 | systemd `tt-bg-shrink.timer` + `.path` |
| 后端插件 | `/opt/tavern-tools/services/plugins/tavern-tools`，软链到 `<ST>/plugins/tavern-tools` |
| 后端仓库 | `/opt/stmd-server`（git clone，自更新靠它） |
| 安装记录 | `/opt/tavern-tools/.update.json`（repoDir / version / installedAt） |
| 磁盘 | 30G 用 7.6G（清理后） |
| 凭据 | 登录信息在 `D:\ZhuSun\资源\77.txt`，**不要写进代码/日志/提交** |

证书：`/root/SillyTavern-1.19.1/certs/cert.pem`（自签，CN=IP + SAN 含 IP/127.0.0.1/localhost，EKU serverAuth，2027-12-12 到期）。

---

## 1.5 网络依赖：哪些功能需要 nginx，哪些 8000 直连也能用（重要）

> 竺笋可能直接用 `http://IP:8000` 连酒馆，也可能走 nginx 的 `https://IP:8443`。
> **写任何网络代码前先问：这个路由是谁在服务？**

| 路由 | 由谁服务 | 8000 直连 | 8443 反代 |
|---|---|---|---|
| `/api/plugins/tavern-tools/*` | **酒馆插件**（ST 进程） | ✅ | ✅ |
| `/api/plugins/tavern-tools/maintenance/*` | 插件转发 → 8931 | ✅ | ✅ |
| `/api/plugins/tavern-tools/blur/*` | 插件转发 → 8932 | ✅ | ✅ |
| `/api/plugins/tavern-avatar/*` | 酒馆插件 | ✅ | ✅ |
| `/avatar-display/*` | 酒馆静态（`public/avatar-display` 软链） | ✅ | ✅ |
| `/tt-maintenance/*` | nginx location → 8931（旧路径，保留） | ❌ 404 | ✅ |
| `/tt-blur-<token>/*` | nginx location → 8932（旧路径，保留） | ❌ 404 | ✅ |

> 0.7.0 起，去重与预模糊都改走插件转发路由，**直连 8000 也能用**；nginx 那两条只剩兼容用途。

对应到功能：

| 功能 | 8000 直连可用？ | 原因 |
|---|---|---|
| 后端更新 | ✅ | 插件路由 |
| 扩展体积清理 | ✅ | 插件路由 |
| iOS 专属修复 | ✅ | 插件路由 |
| 背景图压缩 | ✅ | 插件路由 |
| 聊天备份清理 | ✅ | 插件路由 |
| 角色卡头像优化 | ✅ | 插件路由 + ST 静态软链 |
| 角色卡去重 | ✅ | 走插件转发 `/api/plugins/tavern-tools/maintenance/*` |
| App 的预模糊图 | ✅ | 走插件转发 `/api/plugins/tavern-tools/blur/*` |

### 编码规矩（务必遵守）

1. **新接口一律挂在酒馆插件路由下**（`/api/plugins/<插件>/...`）：它在 ST 进程里，8000/8443 都能用，也不用改 nginx。
2. **前端一律用同源相对路径**（`/api/plugins/...`），**不要**硬编码 `https://host:8443` 或端口号。
3. 确实需要 nginx 路由（静态图片、独立 SSE 路径）时：
   - 必须能在 `GET /status` 里报出 `available`（或接口 404 时前端能分类成 `missing`）；
   - 前端要**降级**而不是报错（现有 `classifyHttp` 已把 404 归为「没后端」）；
   - 在文档里写明「此功能需要反代」。
4. 自更新、补丁、清理这类**管理接口不要走后端 Python 服务**：它们和 ST 生命周期绑在一起更安全，
   也顺便避免「直连 8000 时管理功能全挂」。
5. 服务器侧要拿本机地址时用 `127.0.0.1`，不要拼公网 IP；证书校验一律走 `-k` / 关闭校验（自签）。

### 已知的「直连 8000」退化情况

- 扩展「测试中 → 角色卡去重」会显示 **未检测到后端**（探测 404），这是预期行为，不是坏了。
- App 的预模糊（背景图模糊）不会生效，背景会直接加载原图（更慢，但不报错）。
- 其余功能不受影响。

---

## 2. 仓库与版本纪律

| 仓库 | 内容 | 当前版本 |
|---|---|---|
| `GlacierCifer/stmd-server` | 后端：install.sh、插件、Python 服务、补丁、文档 | **0.6.4** |
| `GlacierCifer/ST-Model-Display` | 扩展（小美化集），前端面板在「测试中」 | **1.16.6** |

- 版本规则写在扩展的 `VERSIONING.md`：**push 前在提交信息里写清动第几位、为什么**；判不准按低的那档走。
- 第二位 = 主要功能；第三位 = 小功能/修补/文档。
- 后端改完必须 `bash install.sh --update --no-nginx --no-config` 才会落到 `/opt/tavern-tools`；
  **`enable --now` 不会重启已在跑的服务**（0.5.1 修过这个坑，别再改回去）。

### 接口契约
`docs/api.md` 列出了所有接口字段。**改字段名 = 破坏契约**：
前端 `ST-Model-Display/modules/beta/features.js` 里每条的 `interpret` / `effect` / `formatResult` 都按字段取值，改了要同步改，否则面板会静默显示成「完成」。

---

## 3. 启动链路与实测

### 服务端（~3.4 秒）
```
supervisord spawn → node server.js 启动 → 插件 import → 监听 8000
日志：04:59:03.268 spawned → 04:59:06.782 RUNNING（含 3 秒 startsecs 判定）
```

可测：
```bash
# 真实冷启动耗时（会断开正在用的会话，挑没人用的时候）
supervisorctl restart st:st_00
sleep 1
until curl -sk -o /dev/null https://127.0.0.1:8000/; do sleep 0.2; done
# 或用日志时间戳算
grep -E "spawned|RUNNING" /var/log/supervisor/supervisord.log | tail -4
```

### 前端冷载（真正的慢点）
```
index.html  719 KB
script.js   500 KB
openai.js   300 KB
slash-commands.js 288 KB
world-info.js 259 KB
jquery-ui.min.js 249 KB
epub.min.js 219 KB
power-user.js 169 KB
style.css   142 KB
+ 16 个扩展各自的 js/css
```
nginx 已开 gzip（`gzip_proxied any`，含 application/javascript），HTTP/2 已开。
**注意**：`location /` 里 `proxy_buffering off`（为了 SSE），会影响大静态文件的吞吐——这是候选优化点。

### 同步/导出细节
- `data/_cache/characters/`（32 MB）是解析缓存，可删，首屏会慢一点。
- `avatar-display/`（40 MB，108 小图 + 107 大图）由 `tavern-avatar` 插件生成，决定角色列表头像体积。
- 扩展合计 479 MB，其中 `.git` ~310 MB（JS-Slash-Runner 一个占 148 MB，且已打包，`gc` 压不动）。

---

## 4. 优化候选（按收益/风险排序）

| # | 候选 | 预期收益 | 风险 | 备注 |
|---|---|---|---|---|
| 1 | 静态资源加长缓存：`location ~* \.(js\|css\|wasm\|png)$ { expires 7d; add_header Cache-Control "public"; }` | 二次打开巨大 | 低（改 URL 版本才失效，ST 升级后文件名不变会吃旧缓存） | 需要配合 `?v=` 或按目录区分 |
| 2 | 把 `proxy_buffering off` 从 `/` 挪到流式接口（`/api/backends/`、`/api/chats/` 的 SSE 部分） | 静态文件吞吐提升 | 中（SSE 若被 buffer 会「不吐字」） | 必须实测流式对话 |
| 3 | `gzip_static on` + 预热 `.gz`（对 719KB 的 index.html 一次压好） | 首字节更快 | 低 | 注意别让 ST 升级后 `.gz` 变旧 |
| 4 | `proxy_http_version 1.1` + `Connection ""` 保持长连接 | 多请求少握手 | 低 | 当前已 1.1，但没显式 keepalive upstream |
| 5 | ST 改回明文 8000，反代只做 TLS（去掉双重 TLS） | 几 ms/请求 | 中（改 ST config + 重启） | 先量再决定是否值得 |
| 6 | 关掉不用的扩展（16 个里挑） | 直接减少前端加载 | 用户可见变化 | 这条最有效，但属于「用户选择」，不是代码优化 |
| 7 | 头像派生图预缩小 `big/`（33 MB → 更小） | 详情页更快 | 低 | 改 `tavern-avatar` 的尺寸参数 |

**做任何一条之前，先记录基线**：
```bash
# 浏览器侧：强刷一次，看 DevTools Network 的 DOMContentLoaded / 完成时间
# 服务端：curl -sk -o /dev/null -w '%{time_total} %{size_download}\n' https://127.0.0.1:8000/
```

---

## 5. 改代码的规矩（血泪版）

1. **先备份再改**：涉及 `/etc/nginx`、`/root/SillyTavern-1.19.1/public/*`、`config.yaml` 时，先 `cp` 到 `/opt/tavern-tools/backup/<时间戳>/`。
2. **nginx 必须 `nginx -t` 通过再 reload**；不通过就回滚，别赌。
3. **public/ 下的文件会被酒馆升级覆盖**：任何前端补丁走 `patches/ios/` 机制（`st-6250-card-replace`、`st-wallpaper-mobile-menu` 两个现成例子），不要绕过它。
4. **改服务端代码 → 重启服务**：`systemctl restart tavern-maintenance tavern-blur`；改插件 `index.mjs` → `supervisorctl restart st:st_00`。
5. **别把 nginx 的 blur 前缀写死**：`install.sh` 的 `ensure_token` 会优先沿用现有 `/tt-blur-<token>/`；随机生成会让 App 里的常量对不上（0.5.1 修过）。
6. **Windows 侧细节**：仓库有 `.gitattributes`（LF）；补丁文本按 LF 存、匹配时行尾无关；PowerShell 里 JSON 数组要 `ConvertTo-Json -InputObject @($arr)`，否则单元素会被拍平。
7. **测试**：扩展 `npm test`（48 条，含 `fetchJson` 兜底与探测分类）；后端没有单测，改接口后用 curl 跑一遍 §8 的验收清单。
8. **不要替她部署到云上再报告**：改完推 Git，告诉她怎么更新；她自己在面板点「后端更新」或 SSH 跑。

---

## 6. 一键反代（待做的功能）

### 现状
`install.sh` 有 `--no-nginx`，nginx 站点是**手工写的**（配置见 §1）。没有：
- 「检测当前是不是走反代」的能力
- 「一键切到反代 / 一键切回直连」的开关
- 面板入口

### 目标（建议形态）
```
GET  /proxy/status
  → {mode: 'direct' | 'proxy', domain, port, certExpiresAt, nginxTest: 'ok'|'fail', auth: true, updatedAt}

POST /proxy/enable  {domain?, port?}    # 写 nginx 站点 + 证书 + htpasswd + reload
POST /proxy/disable                     # 还原为直连（删站点或改 listen）
```
前端在「测试中」加一条：显示当前模式、证书到期、一键切换（切换后提示「云安全组要放行 8443」）。

### 实现要点（照抄现有 `apply_nginx`/`ensure_token` 的思路）
1. **幂等**：用标记块写配置（`# >>> stmd-proxy` … `# <<< stmd-proxy`），重复执行只替换块内内容。
2. **可回滚**：改之前 `cp` 站点文件到备份目录；`nginx -t` 失败就 `mv` 回去再 `nginx -t`。
3. **证书**：复用现有 `certs/cert.pem`；没有就生成（CN=host + SAN 含 IP/域名/localhost + EKU serverAuth）。
4. **basic auth**：`htpasswd -bc /etc/nginx/tavern.htpasswd <user> <pass>`；**密码不要让接口回显**，只回 `auth: true`。
5. **必须保留的三个 location**：`/tt-maintenance/`（basic auth 保护）、`/tt-blur-<token>/`（**不加 auth**，否则 `<img>` 挂 401）、`/`（proxy_pass 上游 + SSE 相关头）。
6. **不能自动化的**：云厂商安全组/防火墙放行 8443 —— 返回提示让用户自己开。
7. **回滚路径**：`POST /proxy/disable` 应能恢复到「8000 直连」的可用状态（哪怕只是删掉站点并 reload）。
8. **验收**：`nginx -t` 通过 → `curl -k https://127.0.0.1:8443/` 200 → 页面能登录 → 流式对话能吐字 → `/tt-blur-*/` 200 → `/tt-maintenance/status` 200。

### 已知坑（反代这块踩过的）
- **iOS ATS/证书**：自签证书必须带 SAN 与 EKU serverAuth，否则 `-9802` 直接拒绝（App 走的是同一套信任策略）。
- **`proxy_buffering off`** 是给 SSE 用的，但会拖慢静态文件；若拆分 location，务必回归「流式对话」。
- **`client_max_body_size 200m`**：角色卡/背景可能有几十 MB，别改小。
- **gzip 对 SSE 不要开**：nginx 默认 `gzip_types` 不含 `text/event-stream`，别手动加。
- **htpasswd 与酒馆自带 basic auth 不是同一套**：`/tt-blur/` 不能挂 auth（图片请求无法应答挑战）。

---

## 7. 历史坑清单（都修过，别改回去）

| 坑 | 表现 | 修法 |
|---|---|---|
| `enable --now` 不重启服务 | 更新代码后行为没变 | 改成 `enable` + `restart` |
| 维护 API 用旧脚本副本 | 新功能（`--classify`）用不上 | 优先 `/opt/tavern-tools/services/helpers/` |
| blur 前缀重装后漂移 | App 里 `/tt-blur-7d3f9a1c2b/` 404 | `ensure_token` 沿用 nginx 里已有的 |
| `fcntl` 只在 Linux 有 | Windows 上 bg-shrink 直接崩 | 已加 try/except 兜底 |
| 插件插件目录任意子目录都会被 ST 加载 | `plugins/tavern-tools.off` 也加载 | 停用要移出 `plugins/` |
| `permission`：`ROOT` 按固定层级推算 | 服务器布局不同 → 版本为空 | 改成「向上找 VERSION」（`findRoot`） |
| 更新后探测闪烁「后端报错」 | 重启期间接口断开 | 识别 `restarting` → 轮询等待 → 提示刷新 |
| jsDelivr 对 `@main` 长缓存 | 更新检查误报「已是最新」 | 加 `api.github.com` 源 + 强制更新 |

---

## 8. 验收清单（改完后逐条过）

```bash
# 1) 服务在跑
supervisorctl status && systemctl is-active tavern-maintenance tavern-blur

# 2) 插件版本与能力
curl -sk -u "$U:$P" https://127.0.0.1:8443/api/plugins/tavern-tools/status | head -c 400

# 3) 补丁状态（两个都应是 applied）
curl -sk -u "$U:$P" https://127.0.0.1:8443/api/plugins/tavern-tools/patches

# 4) 维护 API
curl -s http://127.0.0.1:8931/status

# 5) nginx
nginx -t && curl -sk -o /dev/null -w '%{http_code}\n' https://127.0.0.1:8443/

# 6) 页面（用浏览器）
#    - 设置 → 小美化集 → 测试中：每条能探测、状态正确
#    - 流式对话能吐字（验证 proxy_buffering 改动没伤到 SSE）
#    - 角色列表头像正常（验证 /tt-blur 或 avatar-display）
```

---

## 9. 交接现状（2026-12-12）

- 云端后端 **0.6.3**（0.6.4 只是文档）；扩展 **1.16.6**。
- 「测试中」七条：后端更新（置顶）/ 角色卡去重（自动去重默认关）/ 头像优化 / 背景压缩 / 聊天备份 / 扩展清理 / iOS 修复。
  - **角色卡去重只保留在扩展里**：App（iOS 客户端）那边的入口已在 1.16.x 之后删除（用户要求），
    `Maintenance.swift`、`TavernModel` 里的三个维护方法、`SettingsView` 的「服务器维护」整块都已移除。
- iOS 两个补丁在云端都是 `applied`；**酒馆升级会覆盖 public 文件**，届时回面板重新应用。
- 角色卡去重：107 张卡全是「只有一份」（自动去重跑过），现在无收益。
- 背景压缩：17 张全部 ≤1MB，压缩无收益。
- 头像派生图：40 MB（108 小图 6.7M + 107 大图 33.2M），可删重建。
- 磁盘：30G 用 7.6G。

**开工第一件事**：先复述你要解决的问题（是「重启后回来快」还是「打开页面快」），再按 §3 记录基线，别直接改代码。
