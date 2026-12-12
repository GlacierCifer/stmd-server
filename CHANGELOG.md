# 更新日志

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
