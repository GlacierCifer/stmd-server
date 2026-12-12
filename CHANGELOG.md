# 更新日志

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
