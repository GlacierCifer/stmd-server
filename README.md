# stmd-server · 酒馆自建后端工具

给 **自己部署 SillyTavern** 的人用的一组服务端增强。装一次，全部能力都就位；
酒馆里的「小美化集 → 测试中」会自己探测到它们，没装的人那边只是灰着，不会报错。

> 前端扩展在另一个仓库：[ST-Model-Display](https://github.com/GlacierCifer/ST-Model-Display)
> 两个仓库互不依赖：前端没有后端照样正常工作；后端没有前端也能用命令行。

## 能装出什么

| 能力 | 做什么 | 服务 |
|---|---|---|
| **背景图自动压缩** | 背景目录里单张 >1MB 的图，自动压到长边 2400 / JPEG q85；原件整份备份，文件名不变 | `tt-bg-shrink`（systemd path + timer） |
| **角色卡头像优化** | 把角色卡里的展示图剥离成派生小图，页面只加载派生图 | `tavern-tools` 主插件内置头像模块（v0.8.70 起合并） |
| **角色卡去重** | 角色卡里同一份数据被存两遍（chara / ccv3），去重后体积减半 | `tavern-maintenance` :8931 |
| **预模糊背景** | 手机端不再逐帧做全屏 backdrop 模糊，改用服务端预烘焙的小图 | `tavern-blur` :8932 |
| **控制面** | 上面这些都挂在酒馆自己的 `/api/plugins/tavern-tools/` 下，前端探测一次就知道有什么 | `tavern-tools` 插件 |
| **聊天备份清理** | 酒馆默认每个聊天留 N 份、同长度的重复份会挤掉历史；这里只保留最新 5 个**不同长度**的备份 | `tavern-tools` 插件 |

## 安装

### 推荐给普通用户：一键脚本（不用 cd、不用判断首次/更新）

同一个脚本会自动找酒馆目录（Docker 四目录宿主机见本节末尾的 Docker 小节）、判断首次安装或旧版更新、补齐依赖（含 Python / Pillow）、
直连失败自动换 Git 镜像、更新前端、启动并等待 HTTP 就绪。出错时会打印步骤、命令、退出码和日志最后几行。
安装器失败时若怀疑旧版插件冲突，会询问是否允许卸载旧版插件并全量重新装（含图像处理 / 头像优化插件）。

安卓一键命令的下载地址也会自动轮换（GitHub 直连 → jsDelivr → 镜像）；一个不通就换下一个，4 个都不通才提示下载失败（例如开梯子时遇到 curl (35) Broken pipe 也不会一刀切停住）。

安装结束会再做一次「安装后自检」：逐项打印 角色卡去重 / 角色卡头像优化 / 背景图自动压缩 / 人设头像优化 是否可用；
不可用会带上原因（比如主插件缺内置头像模块或 Pillow）。没有哪项是偷偷坏掉的，也不需要自己去猜「到底还缺什么」。

```bash
# 安卓 Termux / 兼容安卓鸿蒙（在 Termux 原生命令行）
f=$HOME/oneclick.sh; ok=0; for u in 'https://raw.githubusercontent.com/GlacierCifer/stmd-server/main/scripts/oneclick-install.sh' 'https://fastly.jsdelivr.net/gh/GlacierCifer/stmd-server@main/scripts/oneclick-install.sh' 'https://gcore.jsdelivr.net/gh/GlacierCifer/stmd-server@main/scripts/oneclick-install.sh' 'https://gh.catmak.name/github.com/GlacierCifer/stmd-server/raw/main/scripts/oneclick-install.sh'; do echo "尝试下载：$u"; if curl -fSL --connect-timeout 15 --max-time 60 --retry 1 -o "$f" "$u"; then bash "$f"; ok=1; break; fi; done; [ "$ok" = 1 ] || echo '一键脚本下载失败：4 个地址都不通，请把这一行截图发给发布者'

# Linux 云酒馆（任意目录）
curl -fsSL https://raw.githubusercontent.com/GlacierCifer/stmd-server/main/scripts/oneclick-install.sh | sudo bash
```

```powershell
# Windows PowerShell（可在酒馆文件夹的地址栏输入 powershell 后运行）
$wc=New-Object Net.WebClient;$wc.Encoding=[Text.Encoding]::UTF8;$wc.DownloadString('https://raw.githubusercontent.com/GlacierCifer/stmd-server/main/scripts/oneclick-install.ps1')|iex
```

如果云酒馆直连 GitHub 超时，把上面的 `https://raw.githubusercontent.com/` 换成镜像：
`curl -fsSL https://gh.catmak.name/github.com/GlacierCifer/stmd-server/raw/main/scripts/oneclick-install.sh | sudo bash`。
脚本源码在 `scripts/oneclick-install.sh` / `scripts/oneclick-install.ps1`。下面的手动步骤仍然可用于排查。

### Docker 官方镜像（宿主机四卷布局：config / data / plugins / extensions）

官方 `docker compose` 用的 `ghcr.io/sillytavern/sillytavern` 镜像，宿主机上只有 `config/`、`data/`、
`plugins/`、`extensions/` 四个挂载目录；`server.js`、`src/`、`public/` 都在镜像里。**不要**为了让安装器通过
在宿主机伪造 `server.js`，也不要把宿主机目录硬挂到源码上。四目录宿主机直接跑和 Linux 云酒馆同一条一键命令：

```bash
curl -fsSL https://raw.githubusercontent.com/GlacierCifer/stmd-server/main/scripts/oneclick-install.sh | sudo bash
```

- 脚本按挂载自动找正在运行的酒馆容器（把四目录的 `config/` 挂到 `/home/node/app/config` 的那个）。也可以
  `cd` 到四目录所在目录后运行，或 `--st /四目录的宿主机路径` 指定。
- 宿主机不需要 Node / Python。后端源码仓库落在宿主机 `plugins/.tavern-tools-repo`（容器内
  `/home/node/app/plugins/.tavern-tools-repo`），脚本用容器里的 Node 运行其中的
  `install.mjs --st /home/node/app --root /home/node/app/plugins/.tavern-tools`。后端程序、补丁、备份、状态都在
  `plugins/.tavern-tools`；插件桩是 `plugins/tavern-tools/index.mjs`（容器内 `/home/node/app/plugins/tavern-tools/index.mjs`）。
  小美化集前端装到 `data/default-user/extensions/ST-Model-Display`；`extensions/ST-Model-Display` 全局卷也能识别和更新。
- 脚本会备份并打开 `config/config.yaml` 的 `enableServerPlugins`，再 `docker restart` 容器并等待页面/日志里的
  `[tavern-tools] ready`。更新时重跑同一条命令即可。运行前容器必须是启动状态、宿主机终端能执行 `docker`
  （SSH / 1Panel 宿主机终端均可）。
  如果宿主机没有把酒馆端口发布到 `127.0.0.1`（只走反代、容器网络内部访问或端口绑在别的地址），脚本会自动改用
  **本轮容器日志**里的 `[tavern-tools] ready` 判定就绪，不会因为 `127.0.0.1:8000` 不通而误报失败（`--uninstall`
  重建后的等待同样认日志里的 `SillyTavern is listening`）。日志里的 `127.0.0.1:8000` 是容器内地址，不等同宿主机。
- Linux 云酒馆/标准版重启后如果根路径返回 `401` 或 `403`（需要登录或白名单），也视为「已启动、已响应」，
  脚本不会再因为把 401 不当成功而误报 150 秒超时；登录后到「小美化集 → 测试中」查看功能即可。
- 插件自己会识别 Docker（插件桩写 `TT_DOCKER=1`，兜底看 `/.dockerenv`）：`/status` 与 `/env` 都带 `docker: true`；
  面板的「后端更新 / 酒馆本体升级 / 服务控制」标为不可用并给 Docker 文案（请在宿主机重跑一键脚本 / 更新镜像），
  不会在容器里执行 systemctl 或 git pull；缺 Python/Pillow 时 `avatar` 也会明确标不可用并说明原因。
- **重建容器后自动恢复补丁**：脚本写 `plugins/.tavern-tools/docker-entrypoint.sh` 启动钩子。容器是默认 `docker compose`
  管理、使用官方入口、且只有一个默认 compose 文件时，脚本还会自动写同目录的 `docker-compose.override.yml`
  （`compose.yml` 则写 `compose.override.yml`）。下次 `docker compose up -d` 重建容器 / 换镜像时，钩子会先按
  `state/patches.json` 里保存的开关重新 materialize 已启用的补丁，再交给官方 `docker-entrypoint.sh` 启动酒馆。
  `docker restart` 不重建容器，本来就会保留可写层。钩子只在 `backup/materialized/journal.json` 里有「之前确实物化过」
  的记录时才重放——首次还没启用过补丁、总开关已关（`revertAll` 会清空 journal.files）、或已封存（`parked.json`）时都会跳过，不擅自应用；
  日志在 `plugins/.tavern-tools/logs/docker-startup.log`。
  若已有不是本脚本生成的 override、使用多个 `-f` 配置、自定义了 entrypoint、或用 `docker run` 而不是 compose，
  脚本不会改 compose 配置，只打印需要手动加的 `entrypoint: ["/bin/sh", "/home/node/app/plugins/.tavern-tools/docker-entrypoint.sh"]`。
  删除这个 override 文件即可还原官方启动入口。

**Docker 卸载 / 体检**

- 命令行一键卸载（在宿主机跑；`--uninstall` 需要 curl 喂给 `bash -s --`）：

  ```bash
  # 摘掉插件，保留 ROOT 备份/程序与源码仓库（之后再跑安装就是重装）
  curl -fsSL https://raw.githubusercontent.com/GlacierCifer/stmd-server/main/scripts/oneclick-install.sh | sudo bash -s -- --uninstall
  # 连 ROOT 一起删（源码仓库 plugins/.tavern-tools-repo 仍保留，方便重装；要彻底删可手动删它）
  curl -fsSL https://raw.githubusercontent.com/GlacierCifer/stmd-server/main/scripts/oneclick-install.sh | sudo bash -s -- --uninstall --purge
  # 不在四目录里时加 --st /四目录路径
  ```

  脚本在容器内调用 `install.mjs --uninstall` 还原补丁、摘插件桩，再移除**本脚本生成的** `docker-compose.override.yml`
  并按官方入口重建容器（`--force-recreate`）等它就绪。`--purge` 后源码仓库保留。若 entrypoint 是你手动配置的
  （多个 `-f`、自定义 override、非 compose 容器等），脚本不自动重建，只把启动钩子文件改成「直通官方入口」的壳保证容器能启动。
  在面板点「一键卸载后端」也安全：`install.mjs` 卸载后若发现原来的 Docker 启动钩子会写回直通壳，容器仍可启动；
  但面板不会替你重启容器，需要到宿主机 `docker restart`。
- 一键体检 `oneclick-doctor.sh` 也认 Docker 四目录（自动从挂载找酒馆容器，或 `--st /四目录路径`）：
  只读检查四卷挂载、容器内酒馆版本、Node、插件的持久仓库/程序/桩、小美化集版本、`enableServerPlugins`、
  Python/Pillow、辅助服务、`[tavern-tools] ready` 日志、启动钩子/override、本机 Web 响应。
- Windows PowerShell 版 `oneclick-install.ps1` / `oneclick-doctor.ps1` 和 `stmd-wizard.mjs` 不会直接操作 Docker 容器；
  在四卷目录里运行它们会提示改用 WSL/Linux 的 bash 脚本，避免误报「没找到酒馆目录」。

**Docker 下的代价**

- 官方镜像没有 Python / Pillow：**头像缩图、角色卡去重、背景图自动压缩、预模糊不可用**；小优化集的源码补丁、
  设置缓存、备份清理、扩展清理等 JS 功能正常。要让 Docker 里也能用 Python 功能，需要另做带 Python/Pillow 的镜像。
- 小优化集的补丁写进容器可写层里的 `public/`、`src/`：`docker restart` 保留；`docker compose down`、
  `docker compose pull && docker compose up -d` 等**重建容器**会回到镜像原版，再由上面的启动钩子按保存的开关重放
  （仅当钩子已成功装上；没装上时需重跑一键脚本或到「小优化集」重新打开补丁）。新镜像的 ST 版本不在补丁的
  `supports` 范围内时，钩子只记日志并让酒馆照常以原版启动，不会卡住启动。
- 脚本只处理 Docker Engine（Linux 宿主机）；Windows / macOS Docker Desktop 没有可直接运行的 bash，请在
  WSL / Linux 终端里操作。只有网页文件管理器、完全拿不到 Docker 命令时，不能跑一键脚本，需要让有宿主机
  终端权限的人执行，或在 1Panel 容器终端里按容器内路径手动安装。

### 可选：给 Docker 镜像补上 Python / Pillow（完整图像功能）

官方镜像没有 Python/Pillow，想用头像缩图、角色卡去重、背景图压缩、预模糊，就在官方镜像上叠一层。
仓库里已经放好 [`docker/Dockerfile`](docker/Dockerfile)（只加 `python3`、`py3-pillow`、`bash` 三个 Alpine 包，
不复制插件、不改入口；装的仍是你 compose 里原来的官方酒馆）：

**纯新手直接用这一条命令（推荐）**：在能看到 `config/data/plugins/extensions` 的宿主机终端执行，
脚本会自动制作带 Python 的镜像、备份并修改 compose、重建容器，再继续安装；以后重复执行会自动判断是否已有 Python。

```bash
curl -fsSL https://raw.githubusercontent.com/GlacierCifer/stmd-server/main/scripts/oneclick-install.sh | sudo bash -s -- --with-python
```

自动化会：优先用阿里云 Alpine 源（要换源可设 `TT_ALPINE_MIRROR=...`，设为空用官方源）→ `docker build`
`sillytavern-stmd:<当前版本>` → 原 compose 备份为 `*.bak-stmd-<时间戳>`，把那行 `image:` 换成新 tag，
停用指向本地源码的 `build: ..` 行 → `docker compose up -d --force-recreate` → 检查
`python3 -c import PIL` → 继续安装。若自动流程因自定义 compose 失败，下面的手动步骤仍可照做。

```bash
# 1) 在 stmd-server 仓库根目录（本仓库源码所在目录）构建，约 1–2 分钟
docker build -t sillytavern-stmd:latest -f docker/Dockerfile .
# 默认跟随官方 latest（稳定版）；要与当前酒馆一致：加 --build-arg ST_IMAGE=ghcr.io/sillytavern/sillytavern:<你的酒馆版本>，tag 也改对应版本
# 国内网络 apk 下载慢：再加 --build-arg ALPINE_MIRROR=https://mirrors.aliyun.com/alpine

# 2) 验证镜像里 Pillow 真能导入
docker run --rm --entrypoint python3 sillytavern-stmd:latest -c "import PIL; print('Pillow', PIL.__version__)"
```

然后把现有 `docker-compose.yml` 里酒馆服务的 `image:` 改成刚构建的 tag（改前备份），`container_name`、`ports`、
四卷 `volumes` 都保持原样：

```yaml
    image: sillytavern-stmd:latest
```

```bash
docker compose up -d          # 用新镜像重建容器；启动钩子会按已保存开关自动重放补丁
curl -fsSL https://raw.githubusercontent.com/GlacierCifer/stmd-server/main/scripts/oneclick-install.sh | sudo bash
```

重跑一次一键脚本是为了让容器里的安装器探测到 Python/Pillow 并写入插件桩（`TT_PYTHON=python3`）；
脚本还会在容器里启动维护 API（去重）和预模糊两个辅助服务，启动钩子以后每次容器启动也会自动起它们。
完成后到「小优化集 → 测试中」应能看到头像、去重、背景压缩等恢复可用（背景压缩仍没有 systemd 定时器，
在面板点「立即压缩一轮」，或在容器里运行 `bash /home/node/app/plugins/.tavern-tools/services.sh shrink`）。

以后升级酒馆：用新版本号做 `--build-arg ST_IMAGE=...` 重建镜像、更新 compose 的 `image:`、再 `docker compose up -d`
（新镜像里如果版本已超出补丁 `supports`，启动钩子会自动跳过并照常以原版启动；之后按正常流程适配补丁）。
不要直接 `docker compose pull` 拉这个自定义 tag；它是你本地 `docker build` 出来的。

### 交互式：小美化集助手（安装 / 更新 / 卸载 菜单）

已装过、有 Node 的机器（安卓 Termux 在酒馆目录输入；Windows 把 `node` 后面的斜杠改成 `\`）：

```bash
cd ~/SillyTavern
node stmd-server/scripts/stmd-wizard.mjs
# Linux 云酒馆从源码目录运行时：sudo node /opt/stmd-server/scripts/stmd-wizard.mjs --st /path/to/SillyTavern
```

它会显示当前酒馆版本、后端版本、补丁状态，然后让你输入数字选择：

```text
1  安装        （有旧版时先确认，再覆盖安装；保留补丁/备份）
2  更新        （拉取最新后端和前端后重启）
3  卸载        （先只读预检，列出要还原和将保留的文件）
0  退出
```

应用补丁时遇到不是官方原版、可能被其他插件改过的文件，会逐个询问，输入数字而不是 y/n：

- **1 = 是**：先另存冲突快照，再用官方基线和我们的补丁替换；
- **2 = 否**：停止本次补丁应用，**本轮不写任何补丁源码**；**已经完成的安装/更新不会回退**；
- **3 = 跳过并继续**：保留这个文件，继续处理其它正常文件。

直接回车采用最保守的默认（菜单 0、确认 2、冲突 2）。缺备份且归档也补不回等无法安全跳过的问题只显示原因，
不会给“强行继续”的选项。向导的卸载只做普通卸载，**默认保留备份和归档**；要删除整个 ROOT 请按提示另行加 `--purge`。
如果机器还没有 Node，先运行上面的一键安装脚本补齐环境和后端。

面板里可见的「更新后端与前端」和「一键卸载后端」也已经接入同一套核心：

- **更新后端与前端**：把 stmd-server 与已用 Git 安装的小美化集前端一起快进到最新提交，运行最新安装脚本并重启。
  重启后按现有开关重新对账源码补丁；有冲突时在网页里逐个输入 **1 是 / 2 否 / 3 跳过并继续**。
  选 2 停止的是本次补丁应用，已经完成的更新保留。
- **一键卸载后端**：先只读预检，展示能还原多少文件以及哪些文件会原样保留；
  只有确认后才卸载，且默认保留 ROOT 备份。要在同一次卸载中彻底删除备份，需要再明确确认一次。
- 两个按钮都会先看自己的 Git 仓库：本地干净且落后就快进到最新提交，再用新拉下来的控制脚本；
  已经最新就直接用。比较以 Git 提交为准（版本号只用于展示，没升版本的小修复也不会漏）。
  网络不可用或拉取超时（30 秒）时，卸载继续使用手机上现有脚本并明确提示；更新需要新代码，会在超时后报错而不会卡死。
  仓库有未提交改动或历史分叉时不会覆盖，会停下来提示。
- 卸载使用的补丁引擎和原版归档也来自最新控制脚本所在仓库，不会只换安装器外壳却执行 ROOT 里的旧规则。

> 首次迁移：0.8.64 及以前的后端进程仍是旧代码。请先更新前端扩展到 1.17.203（酒馆扩展管理器），
> 再用一键脚本或终端向导升到 0.8.65；之后面板里的更新/卸载按钮才会走这套完整流程。

### 出问题先跑：一键体检（只读，不改任何东西）

检测：设备/系统型号、Node/Git/curl/npm/Python/Pillow、酒馆根目录与关键文件、`tavern-tools` 主插件及其内置头像模块、前端扩展、补丁目标、酒馆端口与后端 capabilities、Termux 软件源；最后给结论。报告会保存到 `$HOME/tavern-health-report.txt`（Windows 同时在桌面），也可以直接截图。

```bash
# 安卓 Termux / 兼容安卓鸿蒙
f=$HOME/doctor.sh; ok=0; for u in 'https://raw.githubusercontent.com/GlacierCifer/stmd-server/main/scripts/oneclick-doctor.sh?v=60dac5a' 'https://fastly.jsdelivr.net/gh/GlacierCifer/stmd-server@60dac5a/scripts/oneclick-doctor.sh' 'https://gcore.jsdelivr.net/gh/GlacierCifer/stmd-server@60dac5a/scripts/oneclick-doctor.sh' 'https://gh.catmak.name/github.com/GlacierCifer/stmd-server/raw/main/scripts/oneclick-doctor.sh'; do echo "尝试下载：$u"; if curl -fSL --connect-timeout 15 --max-time 60 --retry 1 -o "$f" "$u"; then bash "$f"; ok=1; break; fi; done; [ "$ok" = 1 ] || echo '体检脚本下载失败：4 个地址都不通，请把这一行截图发给发布者'

# Linux 云酒馆
curl -fsSL https://raw.githubusercontent.com/GlacierCifer/stmd-server/main/scripts/oneclick-doctor.sh | sudo bash
```

```powershell
# Windows PowerShell
$wc=New-Object Net.WebClient;$wc.Encoding=[Text.Encoding]::UTF8;$wc.DownloadString('https://fastly.jsdelivr.net/gh/GlacierCifer/stmd-server@60dac5a/scripts/oneclick-doctor.ps1')|iex
```

**酒馆版本不限、装在哪都行**：安装器认「当前目录」是不是酒馆根（有 `server.js` 和 `data/`），不看文件夹名。

以下所有命令都假设你**已经进入酒馆根目录**（当前目录能看到 `server.js` 和 `data/`）。

### 云酒馆（Linux 服务器，有 systemd）——完整模式

要求：Linux + systemd + python3 + Pillow（`apt-get install -y python3-pil`）+ node 18 以上（酒馆自带）。
在酒馆根目录执行：

```bash
sudo git clone https://github.com/GlacierCifer/stmd-server.git /opt/stmd-server
sudo bash /opt/stmd-server/install.sh
```

完整模式带：systemd 单元、开机自启、背景压缩的 path/timer、可选的 nginx 片段。
装完重启酒馆（1Panel / supervisor 常见为 `sudo supervisorctl restart st:st_00`，进程名按你的实际值）。
没在酒馆目录里执行时用 `--st` 指定：

```bash
sudo bash /opt/stmd-server/install.sh --st /path/to/SillyTavern
```

### 安卓 Termux / 可装安卓 APK 的鸿蒙——手动模式

仅适用于能安装 Termux 的系统（Android、HarmonyOS 4.x 及以下等兼容安卓的鸿蒙）。
**纯血 HarmonyOS NEXT / HarmonyOS 5+ 不能安装安卓 APK，不支持这条路线。**

先进入酒馆根目录（能看到 `server.js` 和 `data/`；示例里是 `~/SillyTavern`，按你的实际位置改）。
长期运行请给 Termux 加 `termux-wake-lock` 并关闭系统电池优化；酒馆要放在 Termux 私有 home（不要放 `/sdcard`，头像模块需要符号链接）：

```bash
cd ~/SillyTavern          # 必须看到 server.js 和 data/；否则不要往下跑
pkg update && pkg upgrade -y
pkg install -y nodejs-lts git python python-pillow
node -v
git clone https://github.com/GlacierCifer/stmd-server.git && node stmd-server/install.mjs
```

**先确认 `node -v` 能正常输出，再执行 `git clone`。** 如果报 `libicu…not found`，是 Termux 的 Node/ICU 包不是同一轮构建：
先 `pkg update && pkg upgrade -y`，仍不行再 `pkg reinstall nodejs-lts libicu` 后 `node -v`。
不要只装 `libicu` 或手造 `.so` 软链。

如果 `git clone` 一直接超时或 `Failed to connect to github.com:443`，说明这台机器直连不了 GitHub；
可改用 Git 镜像（本次安卓实测可用 `https://gh.catmak.name/github.com/GlacierCifer/stmd-server.git`），
命令仍是 `git clone`，**不要下载 zip 后拷贝/导入**。镜像只替换“从哪拉”，仓库的提交、更新和 `git pull` 不变。

`python` / `python-pillow` 可选：只影响头像缩图、背景压缩、预模糊、去重（去重只需要 Python，不需要 Pillow）。
请用 `pkg install python-pillow`，不要用 `pip install pillow`（Termux 上要编译，慢且可能失败）。
如果 `pkg update` 提示 pip 安装过的包需要重装，是 Termux 升级 Python 后的正常提示。

### Windows（PowerShell）——手动模式

在酒馆根目录执行：

```powershell
git clone https://github.com/GlacierCifer/stmd-server.git
node stmd-server\install.mjs
```

Windows / 安卓 / macOS / 无 systemd 的 Linux 都走 `install.mjs`（macOS 同安卓命令，只是不用 `pkg install`）。
云酒馆和 Windows 可以直接在酒馆目录打开终端（不必 `cd`）；安卓 Termux 要在 TX 里先 `cd ~/SillyTavern`（或实际酒馆目录）。
不需要 root、systemd、nginx。`install.mjs` 会把程序装到 `~/.tavern-tools`，写酒馆插件桩，
并在那里生成 `services.sh`（Linux/macOS/Termux）或 `services.ps1` / `services.cmd`（Windows），
用来手动起停「维护 API / 预模糊」。

手动模式没有：开机自启、定时压缩、nginx 缓存片段。背景压缩可在面板点「立即压缩一轮」，
或运行 `services.sh shrink`。Python 是可选的：没有的话去重（维护 API，只管 Python）与头像缩图（需要 Python + Pillow）不可用；
没有 Pillow 时头像缩图、背景压缩、预模糊不可用，但去重仍可用。终端、日志、备份清理、扩展清理不受影响。

`install.mjs` 会自动写 `<ST>/plugins/tavern-tools/index.mjs`（头像优化是主插件内部模块，不再另写一个插件目录），并把酒馆 `config.yaml`
的 `enableServerPlugins` 改成 `true`（改前备份原文件）。**ST 1.19.1 默认是 `false`，不改这个，插件目录根本不会被扫描。**

装完要做：

1. **重启酒馆**，让它加载服务端插件（supervisord 的话是 `supervisorctl restart st:st_00`）。
2. 需要去重 / 预模糊：`bash ~/.tavern-tools/services.sh start`。Termux 重启、被系统回收后要重新 start。
3. 到酒馆「扩展 → 小美化集 → 测试中」，勾选「这台机器装了后端扩展」。

### 已经装过旧版：升级到最新

不用卸载，也不用重新 clone。工具会分别使用各自的源码仓库目录（云酒馆 `/opt/stmd-server`，安卓 / Windows 是酒馆根目录下的 `stmd-server`）。
**安卓 / Windows 的前端「小美化集」要一起更新**：只升后端会让旧前端调用已经删除的接口（终端、实时后端会失效）。
前端请在酒馆的「扩展（积木）→ 管理扩展 → 小美化集 → 更新」；只有「默认单用户、且当初用 git clone 装的」才可直接用下面注释里的 git 命令。
仍在酒馆根目录执行：

```bash
# 云酒馆（Linux / systemd）
sudo git -C /opt/stmd-server pull --ff-only
sudo bash /opt/stmd-server/install.sh --update --no-nginx --no-config
sudo supervisorctl restart st:st_00   # 进程名按实际值；或重启你的酒馆进程
```

云酒馆的 `--no-config` 会跳过 config 调整；如果这台机器原来 `enableServerPlugins` 不是 `true`，
手动把它改成 `true` 后重启，或去掉 `--no-config` 重新运行安装器（它会把该项设 true 并备份 config）。

```bash
# 安卓 Termux
# 如果酒馆正在这个 Termux 窗口前台运行，先按 Ctrl+C 停掉
cd ~/SillyTavern
git -C stmd-server pull --ff-only
node stmd-server/install.mjs
# 然后在酒馆扩展管理器里更新「小美化集」（更新后刷新页面）
# 默认单用户且是 git 安装时，前端也可：git -C data/default-user/extensions/ST-Model-Display pull --ff-only
# 重启酒馆；需要去重 / 预模糊先起辅助服务，再由 start.sh 前台启动
bash ~/.tavern-tools/services.sh start
bash start.sh
```

```powershell
# Windows PowerShell
git -C stmd-server pull --ff-only
node stmd-server\install.mjs
# 然后关掉酒馆窗口，用原来的方式重启
```

云酒馆和 Termux 升到 0.8.65+ 后，面板的「小美化集 → 更新后端与前端」会一并更新前端、重启后对账源码补丁，并在冲突时逐文件询问 1/2/3。
如果源码目录提示 `Not a git repository`（以前是拷文件装的），重新 `git clone https://github.com/GlacierCifer/stmd-server.git` 一份，改跑新仓库里的安装器即可。
如果已经 `cd` 到酒馆根目录，却报 `fatal: cannot change to 'stmd-server': No such file or directory`：
是这台旧机器没有 `stmd-server` 源码目录（不是目录写错）。在酒馆根目录补 `git clone https://github.com/GlacierCifer/stmd-server.git`，
再 `node stmd-server/install.mjs`，然后继续更新。不要重装 Termux 依赖。

### 手动安装器参数 / 路径报错

- `node <仓库>/install.mjs --st "<酒馆根目录>" --root "<安装目录>" --python python3 --dry-run`
  可以指定路径或预览；`--st` 必须指向能看到 `server.js` 和 `data/` 的那一层。
- 在错误目录跑 `node stmd-server/install.mjs` 会先报「当前目录不是酒馆目录」并退出，**不会写任何文件**。
  先 `cd` 到酒馆根目录，或 `node /path/to/stmd-server/install.mjs --st /path/to/SillyTavern`。
- `git clone` 失败时不要接着跑安装器；用 `git clone ... && node ...` 让后一步只在 clone 成功后才执行。
  如果 `stmd-server` 已存在且非空，不要往里面重复 clone：检查它是不是旧仓库，或者换目录 clone 后用 `--st` 指路。
- 最新安卓/Linux 与 Windows 一键脚本都会检查本机源码完整性：后端仓库必须有有效的 Git HEAD、没有缺失的
  已跟踪文件，并包含 `install.mjs`、`install.sh`、`VERSION` 和内置插件入口。发现不完整会把它改名为
  `stmd-server.old-<时间戳>` 后重新克隆；体检报告也会把这种半成品标成错误，不再误报正常。
- 一键脚本也检查前端扩展的 `manifest.json` / `bundle.js` / `style.css`：Git 安装或非 Git 目录残缺时会备份旧目录并重拉最新；
  文件完整的非 Git 旧前端不擅自动，只提示去扩展管理器更新。
- 本地源码有手工修改、未跟踪文件、未推送提交或分支异常时，也先整目录备份再重拉最新，不直接覆盖；
  同一路径只保留最新 3 份 `.old-<时间戳>` 自动备份（后端和各份前端分别计数），更旧的自动清理。
- 更新前端时不要硬编码 `git -C data/default-user/extensions/...`：全局安装位于
  `<ST>/public/scripts/extensions/third-party/ST-Model-Display`，多用户安装位于各自的 `data/<用户>/extensions/`，
  直接让酒馆扩展管理器判断路径最稳。

### 卸载（含一键卸载）

卸载会**先核验并还原仍属于我们的物化补丁**，再停辅助服务、摘掉内置头像模块对 `index.html` 与派生图的改动，
最后删除 `tavern-tools` 主插件和后端安装目录（兼容旧独立 `plugins/tavern-avatar` 的清理）。角色卡、聊天记录、前端扩展小美化集不受影响：

```bash
# 云酒馆
sudo bash /opt/stmd-server/install.sh --uninstall --purge
```

```bash
# 安卓 Termux
node stmd-server/install.mjs --uninstall --purge
```

```powershell
# Windows PowerShell
node stmd-server\install.mjs --uninstall --purge
```

也可以直接在小美化集面板顶端点「**一键卸载后端**」：先只读预检并列出将保留的文件，默认保留 ROOT 备份和归档；
要彻底删除需再次确认。Termux / systemd 会自动重启酒馆，Windows 需要手动重启一次。

卸载的基础流程不再要求“源码必须全部回到原版才允许退场”：

- **当前还是我们的补丁版** → 从本机备份恢复；备份缺失/损坏时，用随程序发布的**官方原版归档**按精确 ST 版本校验恢复。
- **用户直接 git 升级后，文件已经是新版官方原版** → 原样跳过，不拿旧备份把新版降回旧版。
- **文件被其他插件或手工改过** → 原样跳过并在输出中列出；不覆盖，也不因此整次卸载失败。
- **仍是真错误**（例如目标文件已被删除、我们自己的补丁要还原但备份与同版官方归档都不可用、来源不明的旧标记）→
  **先完成全部只读检查再决定，有一个真错误就一个文件也不写，也暂不卸载插件**，便于保留恢复依据重试。
- `--uninstall --purge` 会显式删除整个 ROOT（包括 `backup/` 和 `upstream/`）；想保留回滚依据时不要加 `--purge`。

“官方原版归档”覆盖当前声明支持范围内的 14 个 ST 标签（1.12.14–1.19.1），只存补丁会碰到的目标文件；
安装器会把归档放进 `ROOT/upstream/`。`upstream/compatibility.json` 逐版本记录声明支持且锚点实测命中的补丁
（1.12.14 6 个 → 1.19.1 27 个），供发布审计核对；**运行时版本闸门仍读取各补丁的 `meta.supports`**，测试保证二者一致。
归档与兼容表只是原版来源和锚点审计报告，**不代表未收录的新版本已支持补丁，也不替代功能测试**。
归档未收录时，只有当前 HEAD **正好是当前版本号的官方标签**才回退到只读 `git show HEAD:<目标>` 取证；
分支/本地提交不当作官方原版，仍需要归档或人工确认。

应用补丁时若发现目标文件不是当前版本的官方原版（可能是其他插件改的），面板会列出冲突并询问：
“确定”＝先把外部版本另存到 `ROOT/backup/conflicts/`，再用官方基线生成我们的补丁版；“取消”＝不改任何文件。
无人值守的命令行可用 `--patches materialized --replace-external <逗号分隔的目标>` 显式同意替换。

常用参数（脚本在 `/opt/stmd-server/install.sh`）：

```bash
sudo bash /opt/stmd-server/install.sh --check        # 只体检，不改任何东西
sudo bash /opt/stmd-server/install.sh --dry-run      # 只打印会做什么
sudo bash /opt/stmd-server/install.sh --st /path/to/SillyTavern --user default-user
sudo bash /opt/stmd-server/install.sh --no-nginx     # 只装服务与插件，不动 nginx
sudo bash /opt/stmd-server/install.sh --uninstall    # 摘掉服务/插件/nginx 片段（数据保留）
sudo bash /opt/stmd-server/install.sh --update --no-nginx --no-config   # 更新程序与服务
```

### 可选：运行时补丁（启动加速 / 后台生成捕获）

补丁只在内存里生效，**磁盘上永远是酒馆原版**，删掉启动参数就完全回滚。默认**不挂载**，装好后端也不会自动生效。

要启用，把酒馆的启动命令改成（步骤 `install.sh` 装完也会打印）：

```bash
node --import file:///opt/tavern-tools/boot/register.mjs server.js
```

并带上两个环境变量：

```
TT_PATCH_DIR=/opt/tavern-tools/patches
TT_PATCH_STATE=/opt/tavern-tools/state/patches.json
```

- 用 systemd 就在酒馆自己的 `[Service]` 里加 `Environment=`；用 supervisord 就加在 `command=` 与环境变量段。
- 不挂载也能用：控制面、预模糊、背景压缩、**生成代理（后台生成恢复）** 都不依赖补丁；只有「服务端被动捕获」和各类启动加速补丁需要它。
- 补丁的锚点按酒馆 **1.19.1** 写；换别的版本时锚点对不上的补丁会被跳过（fail-safe，等于没打），不会把酒馆弄坏。
- 开关在「小美化集 → 性能优化 → 运行时补丁」里，`GET /api/plugins/tavern-tools/runtime-patches` 可以看每个补丁的 `enabled / anchorsOk`。

### 补丁的版本闸门（只打「审计过」的版本）

每个补丁的 `meta.json` 里有一份 **已审计版本区间** `supports`，例如：

```json
"supports": ["1.16.0-1.19.1"]
```

引擎在启动时读酒馆的 `package.json` 版本：

- 落在区间内 → 正常参与（锚点再匹配一次，双保险）；
- **不在区间内 → 一个补丁都不打**，只在日志里说一句「未审计，已跳过」。

这条比「锚点碰巧对得上」安全得多：新版酒馆哪怕锚点还在，也不会被未经审计的补丁改动。

酒馆升级后，重新审计只要一条命令（把各版本原版源码放在一个目录里）：

```bash
# 目录结构：<src>/<版本号>/<target 原路径>，例如 1.19.1/public/script.js
node tools/audit-patches.mjs --src /path/to/stsrc            # 只看结果
node tools/audit-patches.mjs --src /path/to/stsrc --write    # 写回各补丁的 meta.supports
```

当前审计结果（1.12.14 → 1.20.2 共 17 个版本，37 个补丁）：36 个补丁支持到 1.20.2；`st-6250-card-replace` 只到 1.19.1，1.20.0 起上游已官方修复，不再参与物化，也不挡版本闸门。

| 补丁 | 已审计区间 |
|---|---|
| early-bridge / event-slow-log / lazy-character-avatars / modulepreload-core / openai-presets-lazy-server / prompt-manager-lazy-render / quick-reply-reuse / settings-get-cache / settings-payload-cache / st-logo-login / template-preload / themes-lazy-client / themes-lazy-server | 1.12.14-1.20.2 |
| defer-system-extensions | 1.13.1-1.20.2 |
| persona-avatar-lazy | 1.13.2-1.20.2 |
| wi-token-budget / world-info-reuse | 1.13.3-1.20.2 |
| chat-token-prefetch / st-wallpaper-mobile-menu-css | 1.13.4-1.20.2 |
| persona-avatar-direct-url | 1.14.0-1.20.2 |
| chat-append-server / openai-presets-lazy-client / st-wallpaper-mobile-menu | 1.15.0-1.20.2 |
| st-6250-card-replace | 1.16.0-1.19.1 |
| stream-render-morph | 1.16.0-1.20.2 |
| chat-append-client / defer-heavy-init / ext-js-cache-bust / parallel-activate-extensions / parallel-startup-init / st-logo-splash / st-logo-splash-config / st-logo-splash-custom / st-logo-welcome | 1.17.0-1.20.2 |
| regex-disabled-no-reload | 1.19.1-1.20.2 |
| openai-presets-lazy-connection-manager / openai-presets-lazy-shared | 1.20.0-1.20.2 |

> 已删除 4 个补丁，都不再需要改酒馆源码：
> - 生成相关 3 个（`gen-capture-server` / `gen-keepalive-openai` / `gen-stop-notify`）：
>   生成请求走插件代理后，捕获、断开不中止、停止通知都在插件与扩展里完成。
> - `settings-save-dedupe`：改由扩展在 `fetch` 层按内容去重（1.17.39 起）。
>
> `settings-payload-cache` / `world-info-reuse` / `quick-reply-reuse` 这 3 个**保留**：
> 实测第三方扩展装好的时机晚于酒馆第一次拉设置，扩展接不到那一次响应，只能省掉后两次里的一次
> （冷启动 3 次 → 2 次）；这 3 个补丁合起来能做到只拉 1 次，值这个维护成本。
> 扩展侧仍保留设置响应复用（20 秒、并发合流）作为兜底：补丁因版本闸门不生效时它还能省一次。




## 它改了你机器上的哪些地方

全部在这几处，卸载脚本会原样摘掉：

| 位置 | 内容 |
|---|---|
| `/opt/tavern-tools/` | 程序、缓存、备份（`STMD_ROOT` 可改） |
| `/etc/systemd/system/tavern-blur.service` 等 5 个单元 | 服务定义 |
| `<酒馆>/plugins/tavern-tools` | 桩插件（转发到 `/opt/tavern-tools/services/plugins/tavern-tools`；后端不在时只告警，不影响酒馆启动） |
| `nginx` 站点配置 | 一段带标记的 `location`（`/tt-maintenance/`、`/tt-blur-<前缀>/`），改前自动备份、`nginx -t` 失败自动还原 |

头像优化是 `tavern-tools` 主插件内置模块（`services/plugins/tavern-tools/avatar/`）：生成 `data/<用户>/avatar-display/` 与
`public/avatar-display` 软链，并往 `public/index.html` 注入指向 `/api/plugins/tavern-tools/avatar/frontend/avatar-opt.js` 的可卸载脚本。
0.8.70 升级安装时，旧的 `<酒馆>/plugins/tavern-avatar` 会先整目录备份到 `ROOT/backup/legacy-tavern-avatar/` 再移除，
已有派生图、符号链接和旧注入块都会保留并自动改到新路径。

不会动：角色卡与聊天数据、`config.yaml`（除非走了备份调优）。头像模块会改 `public/index.html`
并保留备份，卸载时会摘掉注入行、派生图与软链。

手动检查头像模块（不需要启动面板或 curl；在酒馆目录运行）：

```bash
node "$HOME/.tavern-tools/services/plugins/tavern-tools/avatar/cli.mjs" status --st "$PWD"
node "$HOME/.tavern-tools/services/plugins/tavern-tools/avatar/cli.mjs" install --st "$PWD"
```

Windows 用 `node "$HOME\.tavern-tools\services\plugins\tavern-tools\avatar\cli.mjs" status --st .`。第一条只读查看同步状态；第二条补生成派生图（可重复执行）。

## 回滚

- 单个功能：`systemctl disable --now tavern-blur`（其余同理），不影响酒馆本体
- nginx：`ls /opt/tavern-tools/backup/nginx-*.conf`，挑一份拷回去 + `nginx -t && systemctl reload nginx`
- 全部：`sudo bash install.sh --uninstall`；要连数据一起删加 `--purge`

## 安全边界

- 接口全在 `/api/plugins/` 下，**走酒馆自己的登录态与 CSRF**，不另开证书、不另建密码。
- 服务只监听 `127.0.0.1`，外网只能经 nginx 进来。
- 脚本调用是固定参数 `spawn(python3, [脚本, 参数])`，不拼 shell，不接受用户输入当路径。
- `/tt-blur-<前缀>/` 故意不带 basic auth（页面里的 `<img>` 无法应答 401），安全靠随机前缀；
  前缀在安装时生成，存在 `/opt/tavern-tools/.blur-token`。

## 目录

```
install.sh        安装 / 检查 / 卸载 / 更新
services/         bg-shrink.py · tt-blur.py · maintenance-api.py · plugins/tavern-tools/
systemd/          单元模板（安装时替换路径）
nginx/            location 片段
docs/             接口契约与设计说明
```

## 已知限制

- **Linux + systemd**：完整支持（开机自启、定时压缩、可选的 nginx 片段）。
- **Windows / macOS / 安卓 Termux / 无 systemd 的 Linux**：走 `node install.mjs` 手动模式；插件与手动起停的辅助服务可用，
  但没有开机自启、定时压缩、nginx 片段。运行时补丁需要自己改酒馆启动参数（见上文）。
- **Termux 手动模式的后端更新与酒馆本体升级可用**（后端更新：git pull → 同时快进 Git 安装的前端 → `install.mjs` → 自动重启 → 对账补丁，
  需要后端仓库有 `.git`；酒馆升级需要酒馆目录是 git checkout）。「服务控制」仍只给 systemd / supervisord 部署。
- 酒馆插件机制要求 `enableServerPlugins: true`。**ST 1.19.1 的默认 config 是 `false`；`install.mjs` / `install.sh`（不带 `--no-config`）会把这一项改成 `true` 并备份原 config。** 如果用了 `--no-config` 或改过配置，请确认 `config.yaml` 里是 `true` 再重启。
- 头像优化 v0.8.46 起已随后端安装；**v0.8.70 起并入 `services/plugins/tavern-tools/avatar/` 主插件内部**，
  不再作为第二个服务器插件加载。升级时旧 `plugins/tavern-avatar` 会迁移并备份，旧页面注入和派生图会被新模块接续使用。
- 与「鸡尾酒（Cocktail）」「柏宝库」等同样做后端优化 / 请求改写的插件可能冲突，建议只启用一套；TT酒馆等独立应用暂未做兼容

## 角色卡里的 V2 / V3 是什么

酒馆保存角色卡时，会把同一份 JSON 写成两个 PNG 文本块：

| 块 | 规格 | 谁读 |
|---|---|---|
| `chara` | `chara_card_v2` | 绝大多数前端、导入器、第三方工具 |
| `ccv3` | `chara_card_v3` | 只认新标准的工具 |

- **V3 比 V2 多什么**：规格上 `data` 里多了 `assets`（媒体资源：表情差分、语音、图集，CharX 归档用它携带），以及更细的元数据字段。
- **酒馆自己保存时**并不会往 ccv3 里塞额外数据：它把同一份 JSON 复制一遍、只改 `spec` / `spec_version`。所以两块内容通常**完全一致**——这也是"能安全去重"的前提。
- **代价**：① **兼容性**：老工具和部分平台只读 `chara`，读不到 V3 的 assets；② **体积**：两块同时存，卡片元数据直接翻倍。
- **去重的取舍**：删 `ccv3`、留 `chara`，兼容性最好；真有 V3 专属内容（两块内容不同）的卡会被**跳过**，不会误删。
- **自动去重默认关闭**：它在每次保存后跑、属于持续生效的动作，要不要开由你在面板里勾。

## 后端终端（黑框，0.8.54 起：持久管道会话）

小美化集里的「后端终端（黑框）」是一个在同一台后端机器上保持的持久 shell（cwd=酒馆安装目录、运行账号与酒馆相同）。
POSIX 用 `bash --noprofile --norc`，Windows 用 `powershell.exe -NoLogo -NoProfile -Command -`。
输入框里的内容按行写入 stdin，空发送 = 一个回车，所以可以回答 `Y/n` 确认、行式输入或 REPL；
输出、输入回显都显示在黑框自己的输出区（**不是**「实时后端」的酒馆主进程日志）。
输入后前端约每 1 秒增量拉取一次（仅面板展开且可见时），也有「刷新会话」「重开会话」按钮。

- 接口（前缀 `/api/plugins/tavern-tools`）：
  `GET /terminal/info`、`POST /terminal/session/start`、`POST /terminal/input {sessionId,data}`、
  `GET /terminal/session?since=offset`、`POST /terminal/session/stop`。
- 只有一个会话；`start` 在已有运行中会话时复用。输出/错误合并进 200K 字符环形缓冲，轮询用 `offset` 增量取。
- **闲置回收**：30 分钟没有输入或输出时，后端在下次 start/input/session 请求会回收该 shell 和前台进程；
  会话内按 `lastActivityAt` 惰性判断，不额外跑定时器。下次发送会开新会话。
- **是普通管道（pipe），不是 PTY**：`Y/n`、行式输入可用；`vim/nano` 等全屏 TUI、直接读 tty 的密码提示通常不行。
  也不是酒馆自身 console 的 stdin——那个无法从外部安全注入；这是独立的 shell 子进程。
- **安全边界**：接口在酒馆登录态 + CSRF + 管理员闸门之后，命令以运行酒馆的系统账号执行。
  单人自用没问题；**多人酒馆或共享账号不要开放给不信任的人**。

## 实时后端（0.8.52 起：转播酒馆控制台日志）

小优化集里的「实时后端」折叠块只读展示 **酒馆进程控制台（Windows 点「开始.bat」弹出的那个黑框）最近输出**。
不是 tavern-tools 自己的代码，也不是源码查看器。前端可手动刷新或选每 3 秒 / 每 10 秒自动刷新（默认手动；
只看展开且可见的面板）；后端 `/log` 接口本身每次请求现读，不自己轮询。

- 接口：`GET /log?lines=300`（前缀 `/api/plugins/tavern-tools`）。
- 云端 supervisor：从 `SUPERVISOR_GROUP_NAME` 对应的配置找 stdout_logfile / stderr_logfile，分别读尾部；
  当前云端是 `/opt/1panel/tools/supervisord/log/st.out.log` 与 `st.err.log`，按 stdout / stderr 两块展示。
- Termux：读 `TT_ST_LOG`（例如 st-ctl.sh 的合并 `st.log`；普通启动可自行设置）或 `/proc/self/fd/1` 指向的日志。
- Windows：开始.bat 直接 `node server.js`，没有日志文件；插件在加载时 hook stdout/stderr.write 保留最近输出到内存
  （只从 tavern-tools 加载后开始捕获，启动最前面的几行看不到）。
- 返回 `{ok,mode,text,lineCount,lineLimit,truncated,fetchedAt,sources,note}`；只读、不启动子进程；每次请求现读。
- **权限（0.8.50 起）**：整个 tavern-tools API 只有**管理员账户**可用（`request.user.profile.admin === true`）。
  单人模式默认用户是 admin，不受影响；多人模式普通用户会被 403 `admin-only`，终端、一键卸载、实时后端都不可见/不可用。
