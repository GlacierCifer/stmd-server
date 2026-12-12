# 交接：启动速度优化（后端）

> 写给接手的人（下一个窗口）。读完这份再动代码。
> 目标环境：竺笋的云酒馆（单实例、root、1Panel 托管）。
> 最后更新：2026-12-12，stmd-server 0.7.5 / 扩展 1.16.10 / App 0.8(58)。

---

## 0. 先确认目标，再动手

| 任务 | 现状 | 建议 |
|---|---|---|
| **打开酒馆慢** | 服务端启动 **3.4 秒**（不是瓶颈）；慢在浏览器冷载 **~2.5 MB JS + 16 个扩展** | 先做 §4 的静态资源缓存与 gzip，收益最大 |
| 重启后回来慢 | 3.4 秒里含 supervisord 的 `startsecs=3` 判定 | 空间很小，除非改 startsecs |
| 一键反代 | 已**不再必需**：去重/预模糊都改成插件转发，直连 8000 也能用 | 优先级低，见 §6 |

**开工第一件事**：用 §3 的命令记录基线，再改代码。

---

## 1. 环境事实（这就是现状，别猜）

| 项 | 值 |
|---|---|
| 酒馆 | 1.19.1，`/root/SillyTavern-1.19.1`，node v22.23.4 |
| 进程守护 | **1Panel 的 supervisord**：`/opt/1panel/tools/supervisord/supervisor.d/st.ini`<br>`[program:st]`，`command=node server.js`，`startsecs=3`，`numprocs=1` → 实例名 `st_00` |
| 启停 | `supervisorctl status st:st_00` / `supervisorctl restart st:st_00` |
| **酒馆日志** | `/opt/1panel/tools/supervisord/log/st.out.log`、`st.err.log`（各 2MB 轮转）<br>插件加载错误、我们桩插件的警告都在这里 |
| supervisord 主日志 | `/var/log/supervisor/supervisord.log`（只有启停事件，**没有**酒馆 stdout） |
| ST 监听 | `0.0.0.0:8000`，**TLS 直连**（nginx 反代到 `https://127.0.0.1:8000`，`proxy_ssl_verify off`） |
| nginx | `/etc/nginx/sites-available/tavern`，`listen 8443 ssl http2`，`client_max_body_size 200m`，gzip 已开（`gzip_proxied any`） |
| 维护 API | `127.0.0.1:8931`，systemd `tavern-maintenance.service` |
| 预模糊 | `127.0.0.1:8932`，systemd `tavern-blur.service` |
| 背景压缩 | systemd `tt-bg-shrink.timer` + `.path` |
| 后端程序 | `/opt/tavern-tools`；仓库 `/opt/stmd-server` |
| **插件挂载** | `<ST>/plugins/tavern-tools/index.mjs` 是**桩插件**（目录，不是软链），内部 `import("/opt/tavern-tools/services/plugins/tavern-tools/index.mjs")` 包在 try 里 |
| 磁盘 | 30G 用 7.6G（已清理过一轮） |
| 凭据 | `D:\ZhuSun\资源\77.txt`；**不要写进代码/日志/提交** |
| 证书 | `<ST>/certs/cert.pem`，自签，SAN 含 IP/localhost，EKU serverAuth，2027-12-12 到期 |

---

## 2. 仓库与版本纪律

| 仓库 | 当前版本 |
|---|---|
| `GlacierCifer/stmd-server`（后端） | **0.7.5** |
| `GlacierCifer/ST-Model-Display`（扩展） | **1.16.10** |
| `GlacierCifer/tavern-browser`（iOS App） | 0.8(58) |

- 版本规则（扩展 `VERSIONING.md`）：**push 前在提交信息里写清动第几位、为什么**；
  第二位 = 主要功能，第三位 = 修补/加固/文档。后端仓库沿用同一规则。
- 接口契约：`docs/api.md`。**改字段名 = 破坏契约**，前端
  `ST-Model-Display/modules/beta/features.js` 的 `interpret` / `effect` / `formatResult` 会按字段取值，
  不同步改就会静默显示成「完成」。

### 部署方式（优先面板，失败再 SSH）

```
面板：设置 → 小美化集 → 测试中 → 后端更新 → 立即更新
      （内部：git pull → install.sh --update --no-nginx --no-config --st <ST> --user <用户> → 重启酒馆）

SSH 兜底：
cd /opt/stmd-server && git pull --ff-only
bash /opt/stmd-server/install.sh --update --no-nginx --no-config \
     --st /root/SillyTavern-1.19.1 --user default-user
supervisorctl restart st:st_00
```

> **`--st` / `--user` 必须传**。0.7.4 之前自更新漏传这两个参数，`install.sh` 直接报
> `--st 需要路径`，面板显示「后端错误」——已经修了，但你自己写调用时别重蹈覆辙。

---

## 3. 测量基线（改前先记，改后对比）

### 服务端启动
```bash
supervisorctl restart st:st_00
sleep 1
until curl -sk -o /dev/null https://127.0.0.1:8000/; do sleep 0.2; done
# 或看事件时间
grep -E "spawned|RUNNING" /var/log/supervisor/supervisord.log | tail -4
```
上次实测：`spawned 04:59:03.268 → RUNNING 04:59:06.782`（含 3 秒 startsecs）。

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

### 单请求
```bash
curl -sk -o /dev/null -w '%{time_total}s %{size_download}\n' https://127.0.0.1:8000/
```

### 插件加载是否正常（每次重启后看一眼）
```bash
grep -aE "Plugin loading failed|\[tavern-tools\]" /opt/1panel/tools/supervisord/log/st.out.log | tail -5
```
- 出现 `[tavern-tools] 后端不在` = 桩插件跳过（正常降级）；
- 出现 `Plugin loading failed.` = 插件加载整体失败，**后面的插件会被跳过**，要立刻查。

---

## 4. 优化候选（收益/风险排序）

| # | 候选 | 预期收益 | 风险 | 备注 |
|---|---|---|---|---|
| 1 | 静态资源长缓存（js/css/wasm 加 `expires 7d` + `Cache-Control`） | 二次打开巨大 | 低 | ST 升级文件名不变会吃旧缓存，需配合版本参数或只缓存 `/lib/` |
| 2 | 把 `proxy_buffering off` 从 `location /` 挪到流式接口 | 大文件吞吐↑ | 中 | **必须回归流式对话**（不吐字就是被 buffer 了） |
| 3 | `gzip_static on` + 预热 `.gz`（对 719KB 的 index.html 效果好） | 首字节更快 | 低 | 升级后会变旧，需重建 |
| 4 | upstream keepalive（`proxy_http_version 1.1` + `Connection ""`） | 少握手 | 低 | |
| 5 | ST 改回明文 8000（反代只做 TLS） | 几 ms/请求 | 中 | 改 `config.yaml` + 重启 |
| 6 | 减少启用的扩展（16 个里挑） | 直接减少前端加载 | 用户可见 | 最有效，但属于用户选择 |
| 7 | 头像派生图 `big/` 尺寸调小 | 详情页更快 | 低 | 改 `tavern-avatar` 参数 |

> 已经做过、不要再重复的：磁盘清理（7.6G）、日志 vacuum、扩展 GC（JS-Slash-Runner 已打包、gc 无效）。

---

## 5. 怎么在**不碰云端**的前提下验证（重要）

### 5.1 沙盒（Windows 本机）
- 路径：`D:\AI\Work\st-sandbox\SillyTavern`，端口 **8001**
- 启动前要设环境变量：`TT_PYTHON` / `TT_SHRINK` / `TT_BG_DIR` / `TT_BG_BACKUP` / `TT_ST` / `TT_USER`
- 用途：试补丁、试面板、试脚本；**不要**拿它当云端（没有 systemd/nginx）

### 5.2 浏览器自动化（没有真机也能点）
```powershell
# 依赖已经装好：D:\AI\Work\ssh\node_modules\playwright + D:/chrome-win/chrome.exe
node D:\AI\Work\tmp\check-xxx.js
```
模板要点：
- 打开 `http://127.0.0.1:8001/` → `waitForSelector('#misc_beautify_settings')`
- 取 CSRF：`await (await fetch('/csrf-token')).json()`
- 调用插件接口时带 `X-CSRF-Token`
- 截图：`page.screenshot({ path: '...' })`，看布局就靠它

访问她的云端时用 `httpCredentials`（basic auth），凭据从 `77.txt` 读，**不要打印**。

### 5.3 SSH 助手
```powershell
# 单条/多条命令：JSON 数组，两两一组 [标签, 命令]
# 文件：D:\AI\Work\ssh\ssh_run.js（上传可用 base64：echo '<b64>' | base64 -d > /tmp/x.sh）
node D:\AI\Work\ssh\ssh_run.js D:\AI\Work\tmp\cmds-xxx.json
# 下载：node ssh_get.js pairs.json（[远端, 本地] 数组）
```

### 5.4 云端验证的坑
- 8000 直连要过酒馆自己的 basic auth（凭据不在 config.yaml 里明文），本机 curl 不好测；
  走 8443 + basic auth 即可——**nginx 的 `location /` 就是转发到 `https://127.0.0.1:8000`**，
  所以 8443 通了基本等于 8000 的路由通了。
- `/tt-maintenance/`、`/tt-blur-<token>/` 是 nginx 旧路径；现在功能走插件路由，两套并存。

---

## 6. 一键反代（优先级：低）

现状：nginx 站点是手工写的；`install.sh` 有 `--no-nginx`，但没有「切换反代/直连」的开关。
**由于去重与预模糊已改成插件转发，反代不再是功能前提**，只在「要域名/证书/多用户」时才有价值。

若要做，建议形态：
```
GET  /proxy/status   → {mode, domain, port, certExpiresAt, nginxTest, auth}
POST /proxy/enable {domain?, port?}
POST /proxy/disable
```
实现要点（都在 `install.sh` 现有函数里能抄）：
1. 幂等：用标记块（`# >>> stmd-proxy` … `# <<< stmd-proxy`）替换；
2. 回滚：改前备份站点文件，`nginx -t` 失败就还原；
3. 证书复用现有 `certs/cert.pem`（SAN + EKU serverAuth 必须齐）；
4. 必须保留三个 location：`/tt-maintenance/`（basic auth）、`/tt-blur-<token>/`（**不能加 auth**）、`/`；
5. 云安全组放行 8443 无法自动化 → 返回提示；
6. 验收：`nginx -t` → `curl -k https://127.0.0.1:8443/` 200 → 流式对话能吐字 → `/tt-blur/` 200。

---

## 7. 改代码的规矩（血泪版）

1. **先备份**：涉及 `/etc/nginx`、`<ST>/public/*`、`config.yaml` 时，先 `cp` 到 `/opt/tavern-tools/backup/<时间戳>/`。
2. **nginx 必须 `nginx -t` 通过再 reload**；不通过就回滚。
3. **`<ST>/public/*` 会被酒馆升级覆盖**：任何前端改动走 `patches/ios/` 机制（已有两个例子），不要手改。
4. **改服务端代码 → 重启服务**：`systemctl restart tavern-maintenance tavern-blur`；
   改插件 → `supervisorctl restart st:st_00`。
5. **改 `install.sh` 后必须 `bash -n` 过一遍**，并在**沙盒**先跑 `--dry-run`。
6. **不要手改 1Panel 的 supervisord 配置**（`/opt/1panel/tools/supervisord/` 由面板管理）；
   要改启动参数请在 1Panel「进程守护」里改。
7. **每次 install 会重写桩插件**（`<ST>/plugins/tavern-tools/index.mjs`）：
   改了插件目录结构或路径，必须重新跑一次 `install.sh`。
8. **Windows 细节**：仓库有 `.gitattributes`（LF）；补丁文本匹配是「行尾无关」的；
   PowerShell 里 JSON 数组要 `ConvertTo-Json -InputObject @($arr)`，否则单元素会被拍平；
   不要用 `curl -u "$x"`（无冒号会交互式等密码，卡死作业）。
9. **测试**：扩展 `npm test`（48 条）；后端无单测，改接口后跑 §8 验收清单。
10. **不要替她部署到云上再报告**：改完推 Git，告诉她怎么更新（面板按钮优先）。

---

## 8. 验收清单

```bash
# 1) 服务在跑
supervisorctl status st:st_00 && systemctl is-active tavern-maintenance tavern-blur

# 2) 插件与版本
curl -sk -u "$U:$P" https://127.0.0.1:8443/api/plugins/tavern-tools/status | head -c 300

# 3) 补丁状态（云端两条应为 applied）
curl -sk -u "$U:$P" https://127.0.0.1:8443/api/plugins/tavern-tools/patches

# 4) 维护 API（直连）
curl -s http://127.0.0.1:8931/status

# 5) 插件加载无错
grep -aE "Plugin loading failed|\[tavern-tools\]" /opt/1panel/tools/supervisord/log/st.out.log | tail -5

# 6) nginx
nginx -t && curl -sk -o /dev/null -w '%{http_code}\n' https://127.0.0.1:8443/

# 7) 浏览器：测试中七条能探测；流式对话能吐字；角色列表头像正常
```

---

## 9. 历史坑清单（都修过，别改回去）

| 坑 | 表现 | 修法 |
|---|---|---|
| 自更新丢 `--st` | 面板「后端错误」，install 步骤 ok=false | 显式传参 + `applyUpdate` 参数守卫（0.7.4/0.7.5） |
| 软链挂插件 | `/opt` 被删后插件加载整体失败，连累其他插件 | 改成**桩插件**（0.7.2） |
| `enable --now` 不重启 | 更新代码后行为没变 | `enable` + `restart`（0.5.1） |
| 维护 API 用旧脚本副本 | 新功能用不上 | 优先 `/opt/tavern-tools/services/helpers/` |
| blur 前缀重装漂移 | App 里 `/tt-blur-<旧 token>/` 404 | `ensure_token` 沿用 nginx 里已有的 |
| `fcntl` 仅 Linux | Windows 上 bg-shrink 崩 | try/except 兜底 |
| 插件目录任意子目录都会加载 | `plugins/xxx.off` 也被加载 | 停用要移出 `plugins/` |
| `ROOT` 按固定层级推算 | 服务器布局不同 → 版本为空 | 向上找 `VERSION`（`findRoot`） |
| 更新后立刻探测 | 重启期间接口断开 → 闪「后端报错」 | 识别 `restarting` → 轮询等待 → 提示刷新 |
| jsDelivr 长缓存 | 更新检查误报「已是最新」 | 加 `api.github.com` 源 + 强制更新 |

---

## 10. 交接现状（2026-12-12）

- 后端 **0.7.5**（面板按钮已验证可用），扩展 **1.16.10**，App **0.8(58)** 已装机。
- 七个功能：后端更新（置顶）/ 角色卡去重（自动去重默认关）/ 头像优化 / 背景压缩 / 聊天备份 / 扩展清理 / iOS 修复。
- iOS 两个补丁在云端 **applied**；酒馆升级会覆盖 `public/`，届时回面板重新应用（代码变了会报冲突，不会乱改）。
- 角色卡去重：107 张全是「只有一份」（自动去重跑过），当前无收益。
- 背景压缩：17 张全部 ≤1MB，压缩无收益。
- 头像派生图：40 MB（小图 6.7M / 大图 33.2M），可删重建；首屏 24 张少加载约 17.8 MB。
- 磁盘：30G 用 7.6G。

**下一步建议顺序**：先记 §3 基线 → 做 §4 的第 1、2 项（缓存 + buffering 拆分）→ 每次改完跑 §8 验收。
