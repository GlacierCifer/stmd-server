#!/usr/bin/env bash
# 小美化集 · 一键安装 / 更新（Android Termux / 兼容安卓鸿蒙 / Linux 云酒馆）
#
# 推荐用法（不用先 cd，不用判断自己装没装过）：
#   curl -fsSL <脚本地址> | bash
#   curl -fsSL <脚本地址> | sudo bash        # Linux 云酒馆用 root
#
# 可选：在酒馆目录里直接运行
#   bash oneclick-install.sh
#   bash oneclick-install.sh --st /path/to/SillyTavern
#
# 老用户重跑同一个脚本就是更新；没装过的会自动 clone。
set -Eeuo pipefail

SCRIPT_VERSION="2026-12-15"
STMD_GITHUB="https://github.com/GlacierCifer/stmd-server.git"
STMD_MIRROR="https://gh.catmak.name/github.com/GlacierCifer/stmd-server.git"
FRONT_GITHUB="https://github.com/GlacierCifer/ST-Model-Display.git"
FRONT_MIRROR="https://gh.catmak.name/github.com/GlacierCifer/ST-Model-Display.git"
DIRECT_TIMEOUT="${ONECLICK_DIRECT_TIMEOUT:-20}"

LOG="${ONECLICK_LOG:-$HOME/oneclick-install.log}"
mkdir -p "$(dirname "$LOG")" 2>/dev/null || true
: > "$LOG" 2>/dev/null || true

STEP="启动"
STEP_NO=0
LAST_COMMAND=""
ST_ARG=""
ST=""
PLATFORM=""
REPO=""
ROOT=""
PORT=""
SERVER_PID=""
ST_LOG=""

say() { printf '%s\n' "$*" | tee -a "$LOG"; }

step() {
    STEP_NO=$((STEP_NO + 1))
    STEP="$*"
    say ""
    say "【${STEP_NO}】$*"
}

fail() {
    local why="${1:-有一个步骤没有成功}" rc="${2:-1}" cmd="${3:-${LAST_COMMAND:-}}"
    trap - ERR
    {
        printf '\n'
        printf '============= 一键脚本出错了 =============\n'
        printf '步骤：%s\n' "$STEP"
        printf '原因：%s\n' "$why"
        if [ -n "$cmd" ]; then printf '命令：%s\n' "$cmd"; fi
        printf '退出码：%s\n' "$rc"
        printf '完整日志：%s\n' "$LOG"
        printf '\n---- 日志最后几行 ----\n'
        tail -n 12 "$LOG" 2>/dev/null || true
        printf '\n请把这一屏截图发给发布者。\n'
        printf '==========================================\n'
    } >&2
    exit "$rc"
}

on_err() {
    local rc=$?
    local cmd="${BASH_COMMAND:-}"
    trap - ERR
    fail "有一条命令没有成功" "$rc" "$cmd"
}
trap on_err ERR

usage() {
    awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"
    exit 0
}

while [ $# -gt 0 ]; do
    case "$1" in
        --st)
            [ $# -ge 2 ] || fail "--st 后面需要一个酒馆目录" 2
            ST_ARG="$2"
            shift 2
            ;;
        -h|--help)
            usage
            ;;
        *)
            fail "不认识的参数：$1（本脚本不需要参数；直接运行即可）" 2
            ;;
    esac
done

say "小美化集 · 一键安装/更新（脚本 ${SCRIPT_VERSION}）"
say "正在识别环境…"

# ── 1. 平台识别 ────────────────────────────────────────────
if [[ "${PREFIX:-}" == *com.termux* || -n "${TERMUX_VERSION:-}" || "${HOME:-}" == /data/data/com.termux/* ]]; then
    PLATFORM="termux"
elif [ "$(uname -s 2>/dev/null || echo unknown)" = "Linux" ]; then
    PLATFORM="linux"
else
    fail "这个脚本只支持 Android Termux / 兼容安卓鸿蒙 / Linux 云酒馆。Windows 请用 PowerShell 版脚本。" 2
fi

if [ "$PLATFORM" = "termux" ]; then
    say "  · 平台：Android Termux / 兼容安卓的鸿蒙"
else
    say "  · 平台：Linux 云酒馆"
    if [ "${EUID:-$(id -u)}" -ne 0 ]; then
        fail "Linux 云酒馆需要 root 权限。请把命令改成 curl -fsSL <脚本地址> | sudo bash 再试。" 2
    fi
fi

# ── 2. 自动找酒馆目录 ──────────────────────────────────────
looks_st() {
    [ -f "$1/server.js" ] && [ -d "$1/data" ] && [ -f "$1/config.yaml" ]
}

find_st() {
    local -a found=()
    local d f
    if [ -n "$ST_ARG" ]; then
        [ -d "$ST_ARG" ] || fail "你给的酒馆目录不存在：$ST_ARG" 2
        looks_st "$ST_ARG" || fail "这个目录不像酒馆根目录（要有 server.js、data、config.yaml）：$ST_ARG" 2
        ST="$(cd "$ST_ARG" && pwd -P)"
        return
    fi
    if looks_st "$PWD"; then
        ST="$(pwd -P)"
        return
    fi
    for d in "$HOME/SillyTavern" "$HOME/sillytavern" "$HOME/SillyTavern-1.19.0" "$HOME/SillyTavern-1.19.1"; do
        if looks_st "$d"; then
            found+=("$(cd "$d" && pwd -P)")
        fi
    done
    while IFS= read -r f; do
        d="$(dirname "$f")"
        if looks_st "$d"; then
            found+=("$d")
        fi
    done < <(find "$HOME" -maxdepth 4 -type f -name server.js -not -path '*/node_modules/*' 2>/dev/null || true)

    if [ ${#found[@]} -gt 0 ]; then
        mapfile -t found < <(printf '%s\n' "${found[@]}" | sort -u)
    fi
    if [ ${#found[@]} -eq 1 ]; then
        ST="${found[0]}"
    elif [ ${#found[@]} -eq 0 ]; then
        fail "没找到酒馆目录（要有 server.js、data、config.yaml）。请先安装并至少打开一次 SillyTavern，或 cd 到酒馆目录后再运行。" 2
    else
        say "找到多个酒馆目录，不能自动确定："
        for d in "${found[@]}"; do say "  - $d"; done
        fail "请在要更新的那个酒馆目录里打开终端，再运行本脚本。" 2
    fi
}

step "查找 SillyTavern 酒馆目录"
find_st
say "  · 酒馆目录：$ST"
PORT="$(sed -nE 's/^[[:space:]]*port:[[:space:]]*([0-9]+).*/\1/p' "$ST/config.yaml" | head -n 1)"
if ! [[ "${PORT:-}" =~ ^[0-9]+$ ]]; then
    PORT=8000
fi

ask_reinstall() {
    if [ ! -r /dev/tty ]; then
        return 1
    fi
    local reply=""
    while true; do
        printf '\n检测到旧版插件冲突，是否允许卸载旧版插件并全量重新安装（含图像处理 / 头像优化插件）？[y/N] ' > /dev/tty
        IFS= read -r reply < /dev/tty || reply=""
        case "$reply" in
            y|Y|yes|YES|是) return 0 ;;
            n|N|no|NO|否|'') return 1 ;;
            *) printf '请输入 y 或 n。\n' > /dev/tty ;;
        esac
    done
}

reinstall_backend_if_conflict() {
    say "  ✗ 后端安装器执行失败，可能是旧版本插件冲突。"
    say "  ---- 安装器最后几行 ----"
    tail -n 12 "$LOG" >&2 || true
    say ""
    if ! [ -r /dev/tty ]; then
        fail "安装器失败，且当前没有可交互的终端询问是否重装。请在手机终端 / 云终端里重新运行本脚本。" 1
    fi
    if ! ask_reinstall; then
        fail "已取消全量重装。旧版插件冲突尚未处理，本次没有继续改别的。" 1
    fi
    say "  · 你已同意：先卸载旧版插件，再全量重新安装（含图像处理 / 头像优化插件）…"
    if [ "$PLATFORM" = "termux" ]; then
        ( cd "$ST" && node "$REPO/install.mjs" --uninstall --purge ) >>"$LOG" 2>&1
        ( cd "$ST" && node "$REPO/install.mjs" ) >>"$LOG" 2>&1
    else
        bash "$REPO/install.sh" --uninstall --purge --st "$ST" --user default-user >>"$LOG" 2>&1
        bash "$REPO/install.sh" --no-nginx --st "$ST" --user default-user >>"$LOG" 2>&1
    fi
    say "  ✓ 旧版插件已卸载，并已全量重新安装（含图像处理 / 头像优化插件）"
}

# ── 3. 别名 / 帮助函数 ─────────────────────────────────────
node_version() {
    node -v 2>>"$LOG"
}

node_major() {
    node -p 'process.versions.node.split(".")[0]' 2>>"$LOG" || true
}

node_is_ok() {
    command -v node >/dev/null 2>&1 && node_version >/dev/null 2>&1 && [ "$(node_major)" -ge 20 ] 2>/dev/null
}

run_pkg() {
    DEBIAN_FRONTEND=noninteractive pkg "$@" 2>&1 | tee -a "$LOG"
}

TERMUX_MIRRORS=(
    "mirrors.tuna.tsinghua.edu.cn|https://mirrors.tuna.tsinghua.edu.cn/termux/apt/termux-main"
    "mirrors.bfsu.edu.cn|https://mirrors.bfsu.edu.cn/termux/apt/termux-main"
    "mirrors.ustc.edu.cn|https://mirrors.ustc.edu.cn/termux/termux-main"
    "mirrors.aliyun.com|https://mirrors.aliyun.com/termux/termux-main"
    "mirrors.nju.edu.cn|https://mirrors.nju.edu.cn/termux/apt/termux-main"
    "mirrors.cernet.edu.cn|https://mirrors.cernet.edu.cn/termux/apt/termux-main"
    "mirrors.zju.edu.cn|https://mirrors.zju.edu.cn/termux/apt/termux-main"
)

termux_switch_mirror() {
    local url="$1"
    local src="${PREFIX}/etc/apt/sources.list"
    [ -f "$src" ] || return 1
    [ -f "${src}.oneclick-backup" ] || cp -p "$src" "${src}.oneclick-backup" || return 1
    awk -v u="$url" '
        /^[[:space:]]*deb[[:space:]]/ { sub(/https?:\/\/[^[:space:]]+/, u) }
        { print }
    ' "$src" > "${src}.oneclick-tmp" || return 1
    mv "${src}.oneclick-tmp" "$src"
}

termux_try_mirrors_install() {
    local item name url
    local src="${PREFIX}/etc/apt/sources.list"
    for item in "${TERMUX_MIRRORS[@]}"; do
        name="${item%%|*}"
        url="${item#*|}"
        say "  · 测试国内镜像：$name …"
        if ! curl -fsSIL --max-time 15 -o /dev/null "$url/dists/stable/InRelease" >>"$LOG" 2>&1; then
            say "  · $name 连不上，换下一个"
            continue
        fi
        say "  · 切换到 $name 并重试 pkg update / install…"
        if ! termux_switch_mirror "$url"; then
            say "  · 改写 Termux 软件源失败（$name），换下一个"
            continue
        fi
        if run_pkg update -y && run_pkg install -y nodejs-lts git curl python python-pillow; then
            say "  ✓ 已通过国内镜像 $name 安装依赖"
            return 0
        fi
        say "  · $name 能连但装依赖没成功，试下一个"
    done
    say "  · 测试的国内镜像都没成功，恢复原来的 Termux 软件源"
    if [ -f "${src}.oneclick-backup" ]; then
        cp -p "${src}.oneclick-backup" "$src" 2>/dev/null || true
    fi
    return 1
}

# ── 4. 依赖（Termux 自动补齐 Python/Pillow；云酒馆用 apt 补 Python/Pillow）──
if [ "$PLATFORM" = "termux" ]; then
    step "检查并补齐 Termux 依赖（Node / Git / Python / Pillow）"
    need=0
    if ! command -v node >/dev/null 2>&1 || ! node_version >/dev/null 2>&1; then need=1; fi
    if [ "$need" -eq 0 ] && [ "$(node_major)" -lt 20 ] 2>/dev/null; then need=1; fi
    command -v git >/dev/null 2>&1 || need=1
    command -v curl >/dev/null 2>&1 || need=1
    command -v python >/dev/null 2>&1 || need=1
    if command -v python >/dev/null 2>&1 && ! python -c 'import PIL' >/dev/null 2>&1; then need=1; fi

    if [ "$need" -eq 1 ]; then
        say "  · 发现缺少或损坏的依赖。接下来会实时显示 pkg 输出——屏幕有滚动就说明在干活，不是卡死。"
        say "  · [1/3] 刷新 Termux 软件源（pkg update）…"
        installed_ok=0
        if run_pkg update -y; then
            say "  ✓ [1/3] 软件源已刷新"
        else
            say "  · 当前软件源连不上（常见：gnlug.org 等外网源打不开）。自动换国内镜像重试…"
            if termux_try_mirrors_install; then
                installed_ok=1
            else
                fail "Termux 当前软件源和测试的国内镜像都下载失败。请检查手机网络后再运行。" 1 "pkg update"
            fi
        fi

        if [ "$installed_ok" -eq 0 ]; then
            say "  · [2/3] 安装 Node / Git / curl / Python / Pillow…"
            if run_pkg install -y nodejs-lts git curl python python-pillow; then
                installed_ok=1
            else
                say "  · 当前软件源下载依赖失败。自动换国内镜像重试…"
                if termux_try_mirrors_install; then
                    installed_ok=1
                else
                    fail "Termux 依赖装不下来：当前源和测试的国内镜像都失败了。请检查手机网络后再运行。" 1 "pkg install"
                fi
            fi
        fi
        if [ "$installed_ok" -eq 1 ]; then
            say "  ✓ [3/3] 依赖包安装结束，开始复验 Node / Python / Pillow…"
        else
            fail "依赖安装没有完成，但脚本没有拿到具体错误。" 1 "pkg install"
        fi
        if ! node_version >/dev/null 2>&1; then
            say "  · Node 仍无法运行，重装 nodejs-lts / libicu…"
            run_pkg reinstall nodejs-lts libicu
        fi
    fi

    if ! node_is_ok; then
        fail "Node 仍不可用或版本低于 20（酒馆要求 Node ≥ 20）。请把日志里的报错发给发布者。" 2 "node -v"
    fi
    if ! command -v python >/dev/null 2>&1; then
        fail "Python 没有装上，去重 / 头像 / 背景压缩会不可用。请把日志发给发布者。" 2
    fi
    if ! python -c 'import PIL' >/dev/null 2>&1; then
        say "  · Pillow 仍不可用，最后尝试安装 python-pillow…"
        if ! run_pkg install -y python-pillow; then
            fail "Pillow 安装失败：头像缩图 / 背景压缩 / 预模糊 / 去重会不可用。请把这一屏发给发布者。" 1
        fi
        python -c 'import PIL' >/dev/null 2>&1 || fail "Pillow 安装后仍无法导入。请把这一屏发给发布者。" 1 "python -c 'import PIL'"
    fi
    say "  · 已就绪：$(node_version) · $(python --version 2>&1) · $(git --version 2>&1 | awk '{print $1, $3}')"
else
    step "检查云酒馆依赖（Node / Git / Python3 / Pillow）"
    for c in node git curl python3; do
        command -v "$c" >/dev/null 2>&1 || fail "缺少必需依赖：$c。请先安装后再运行一键脚本。" 2
    done
    node_is_ok || fail "Node 不可用或版本低于 20（酒馆要求 Node ≥ 20）。启动日志请发给发布者。" 2 "node -v"
    if ! python3 -c 'import PIL' >/dev/null 2>&1; then
        say "  · 检测到 Python3 或 Pillow 缺失，尝试用系统包管理器安装…"
        if command -v apt-get >/dev/null 2>&1; then
            DEBIAN_FRONTEND=noninteractive apt-get update -y >>"$LOG" 2>&1
            DEBIAN_FRONTEND=noninteractive apt-get install -y python3 python3-pil >>"$LOG" 2>&1
        elif command -v dnf >/dev/null 2>&1; then
            dnf install -y python3 python3-pillow >>"$LOG" 2>&1
        elif command -v yum >/dev/null 2>&1; then
            yum install -y python3 python3-pillow >>"$LOG" 2>&1
        else
            fail "找不到 Python3/Pillow，也未识别到 apt-get/dnf/yum。请手动安装 Python3 和 Pillow 后再运行。" 2
        fi
        python3 -c 'import PIL' >/dev/null 2>&1 || fail "Python3 或 Pillow 安装后仍不可用。请把这一屏发给发布者。" 2 "python3 -c 'import PIL'"
    fi
    say "  · 已就绪：$(node_version) · $(python3 --version 2>&1) · Pillow ok"
fi

# ── 5. 找到 / 更新后端仓库 ─────────────────────────────────
if [ "$PLATFORM" = "termux" ]; then
    REPO="$ST/stmd-server"
else
    REPO="/opt/stmd-server"
fi

clone_repo() {
    local url1="$1" url2="$2" dest="$3" label="$4"
    if [ -e "$dest" ]; then
        fail "$label 目录已存在但不是一个可用的 git 仓库：$dest（不会覆盖现有文件）" 2
    fi
    say "  · 直连 GitHub 拉取 ${label}…"
    if timeout -k 5 "$DIRECT_TIMEOUT" git clone --depth 1 "$url1" "$dest" >>"$LOG" 2>&1; then
        say "  ✓ ${label} 已获取"
        return 0
    fi
    say "  · 直连 GitHub 没成功，自动换 Git 镜像重试（可能还需等一会）…"
    rm -rf "$dest"
    if timeout -k 5 180 git clone --depth 1 "$url2" "$dest" >>"$LOG" 2>&1; then
        say "  ✓ ${label} 已从镜像获取"
        return 0
    fi
    rm -rf "$dest"
    fail "${label} 从 GitHub 和镜像都没拉下来（网络中断或超时）。请看日志：$LOG" 1 "git clone"
}

pull_repo() {
    local dir="$1" mirror="$2" label="$3"
    say "  · 检测到旧的 ${label}，直接更新（不会重新 clone）…"
    if timeout -k 5 "$DIRECT_TIMEOUT" git -C "$dir" pull --ff-only >>"$LOG" 2>&1; then
        say "  ✓ ${label} 已更新"
        return 0
    fi
    say "  · 直连更新没成功，自动换 Git 镜像重试（可能还需等一会）…"
    if timeout -k 5 180 git -C "$dir" -c "remote.origin.url=$mirror" pull --ff-only >>"$LOG" 2>&1; then
        say "  ✓ ${label} 已从镜像更新"
        return 0
    fi
    fail "${label} 直连和镜像都没更新成功（旧版本没有动）。请看日志：$LOG" 1 "git pull --ff-only"
}

repo_worktree_ok() {
    local dir="$1" rel deleted
    shift
    [ -d "$dir/.git" ] || return 1
    git -C "$dir" rev-parse --verify HEAD >/dev/null 2>&1 || return 1
    git -C "$dir" rev-parse --is-inside-work-tree >/dev/null 2>&1 || return 1
    deleted="$(git -C "$dir" ls-files -d 2>/dev/null || true)"
    [ -z "$deleted" ] || return 1
    for rel in "$@"; do
        [ -f "$dir/$rel" ] || return 1
    done
    return 0
}

prune_repo_backups() {
    local base="$1" keep="${2:-3}" remove i
    local -a backups=()
    shopt -s nullglob
    backups=("${base}.old-"*)
    shopt -u nullglob
    remove=$(( ${#backups[@]} - keep ))
    [ "$remove" -gt 0 ] || return 0
    for ((i=0; i<remove; i++)); do
        [ -e "${backups[$i]}" ] || continue
        rm -rf -- "${backups[$i]}"
        say "  · 清理更旧的仓库备份（只保留最新 $keep 份）：${backups[$i]}"
    done
}

repo_backup_dir() {
    local dir="$1"
    REPO_BACKUP="${dir}.old-$(date +%Y%m%d-%H%M%S)"
    if [ -e "$REPO_BACKUP" ]; then
        REPO_BACKUP="${REPO_BACKUP}-$$"
    fi
    mv "$dir" "$REPO_BACKUP"
    prune_repo_backups "$dir" 3
}

repo_pull_safe() {
    local dir="$1" dirty ahead
    dirty="$(git -C "$dir" status --porcelain 2>/dev/null || true)"
    [ -z "$dirty" ] || return 1
    ahead="$(git -C "$dir" rev-list --count '@{u}..HEAD' 2>/dev/null || true)"
    [ "$ahead" = 0 ] || return 1
    return 0
}

step "拉取/更新后端源码（stmd-server）"
BACKEND_REQUIRED=(install.mjs install.sh VERSION services/plugins/tavern-tools/index.mjs services/plugins/tavern-tools/avatar/index.mjs)
prune_repo_backups "$REPO" 3
if repo_worktree_ok "$REPO" "${BACKEND_REQUIRED[@]}" && repo_pull_safe "$REPO"; then
    pull_repo "$REPO" "$STMD_MIRROR" "后端源码"
    if ! repo_worktree_ok "$REPO" "${BACKEND_REQUIRED[@]}"; then
        say "  · 更新后源码仍不完整（缺关键文件或 Git 检出损坏），先备份再重新克隆…"
        repo_backup_dir "$REPO"
        say "    → 备份：$REPO_BACKUP"
        clone_repo "$STMD_GITHUB" "$STMD_MIRROR" "$REPO" "后端源码"
    fi
elif [ -e "$REPO" ]; then
    if [ -d "$REPO/.git" ]; then
        if repo_worktree_ok "$REPO" "${BACKEND_REQUIRED[@]}"; then
            say "  · 后端源码有本地改动或未推送提交，先备份原目录，再重新拉取最新版本…"
        else
            say "  · 发现源码仓库不完整（Git 损坏或缺少关键文件，可能是上次克隆被中断），先备份再重新拉取最新版本…"
        fi
    else
        say "  · 发现旧源码目录但不是 git 仓库，先备份再重新拉取最新版本…"
    fi
    repo_backup_dir "$REPO"
    say "    → 备份：$REPO_BACKUP（同一目录只保留最新 3 份备份）"
    clone_repo "$STMD_GITHUB" "$STMD_MIRROR" "$REPO" "后端源码"
else
    clone_repo "$STMD_GITHUB" "$STMD_MIRROR" "$REPO" "后端源码"
fi
repo_worktree_ok "$REPO" "${BACKEND_REQUIRED[@]}" || fail "后端源码已拉取，但仍缺少 install.mjs / VERSION / 内置插件等关键文件。请把这一屏和日志发给发布者。" 2

# ── 6. 停掉 Termux 上旧的酒馆进程（如果有）──────────────
stop_termux_st() {
    local -a pids=()
    local d cwd cmd p
    for d in /proc/[0-9]*; do
        [ -r "$d/cmdline" ] || continue
        cwd="$(readlink "$d/cwd" 2>/dev/null || true)"
        [ "$cwd" = "$ST" ] || continue
        cmd="$(tr '\0' ' ' < "$d/cmdline" 2>/dev/null || true)"
        case "$cmd" in
            *node*server.js*) pids+=("${d##*/}") ;;
        esac
    done
    if [ ${#pids[@]} -eq 0 ]; then
        say "  · 没有发现正在运行的酒馆"
        return 0
    fi
    say "  · 发现正在运行的酒馆（PID ${pids[*]}），先停掉它…"
    for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done
    for _ in $(seq 1 50); do
        local alive=0
        for p in "${pids[@]}"; do
            if kill -0 "$p" 2>/dev/null; then alive=1; fi
        done
        [ "$alive" -eq 0 ] && break
        sleep 0.2
    done
    for p in "${pids[@]}"; do
        if kill -0 "$p" 2>/dev/null; then kill -9 "$p" 2>/dev/null || true; fi
    done
    sleep 1
}

if [ "$PLATFORM" = "termux" ]; then
    step "暂停旧酒馆并运行后端安装器"
    stop_termux_st
    if [ -f "$HOME/.tavern-tools/services.sh" ]; then
        bash "$HOME/.tavern-tools/services.sh" stop >>"$LOG" 2>&1 || true
    fi
    if ! ( cd "$ST" && node "$REPO/install.mjs" ) >>"$LOG" 2>&1; then
        reinstall_backend_if_conflict
    fi
    ROOT="$HOME/.tavern-tools"
else
    step "运行云酒馆后端安装器"
    if ! bash "$REPO/install.sh" --no-nginx --st "$ST" --user default-user >>"$LOG" 2>&1; then
        reinstall_backend_if_conflict
    fi
    ROOT="/opt/tavern-tools"
fi
say "  ✓ 后端安装器执行完成（版本 $(tr -d '[:space:]' < "$REPO/VERSION" 2>/dev/null || echo ?)）"

# ── 7. 更新或首次安装前端「小美化集」──────────────────────
front_paths=()
if [ -d "$ST/public/scripts/extensions/third-party/ST-Model-Display" ]; then
    front_paths+=("$ST/public/scripts/extensions/third-party/ST-Model-Display")
fi
for d in "$ST"/data/*/extensions/ST-Model-Display; do
    if [ -d "$d" ]; then
        front_paths+=("$d")
    fi
done
for d in "${front_paths[@]}"; do
    prune_repo_backups "$d" 3
done

step "更新/安装前端「小美化集」"
FRONT_REQUIRED=(manifest.json bundle.js style.css)
front_files_ok() {
    local dir="$1" rel
    shift
    for rel in "$@"; do
        [ -f "$dir/$rel" ] || return 1
    done
    return 0
}
reinstall_front_dir() {
    local dir="$1" why="$2"
    say "  · ${why}，先备份再重新拉取最新版本…"
    repo_backup_dir "$dir"
    say "    → 备份：$REPO_BACKUP（同一目录只保留最新 3 份备份）"
    clone_repo "$FRONT_GITHUB" "$FRONT_MIRROR" "$dir" "前端小美化集"
    repo_worktree_ok "$dir" "${FRONT_REQUIRED[@]}" || fail "前端源码已拉取，但仍缺少 manifest.json / bundle.js / style.css。请把日志发给发布者。" 2
}
if [ ${#front_paths[@]} -eq 0 ]; then
    mkdir -p "$ST/data/default-user/extensions"
    clone_repo "$FRONT_GITHUB" "$FRONT_MIRROR" "$ST/data/default-user/extensions/ST-Model-Display" "前端小美化集"
    repo_worktree_ok "$ST/data/default-user/extensions/ST-Model-Display" "${FRONT_REQUIRED[@]}" || fail "前端源码已拉取，但仍缺少 manifest.json / bundle.js / style.css。请把日志发给发布者。" 2
else
    for d in "${front_paths[@]}"; do
        if repo_worktree_ok "$d" "${FRONT_REQUIRED[@]}" && repo_pull_safe "$d"; then
            pull_repo "$d" "$FRONT_MIRROR" "前端小美化集"
            if ! repo_worktree_ok "$d" "${FRONT_REQUIRED[@]}"; then
                reinstall_front_dir "$d" "前端更新后仍不完整（缺关键文件或 Git 检出损坏）"
            fi
        elif [ -d "$d/.git" ]; then
            if repo_worktree_ok "$d" "${FRONT_REQUIRED[@]}"; then
                reinstall_front_dir "$d" "前端有本地改动或未推送提交"
            else
                reinstall_front_dir "$d" "前端源码仓库不完整（Git 损坏或缺少关键文件）"
            fi
        elif front_files_ok "$d" "${FRONT_REQUIRED[@]}"; then
            say "  ⚠ 这个前端目录文件完整但不是 git 安装，脚本不改它：$d（请在酒馆扩展管理器里更新）"
        else
            reinstall_front_dir "$d" "前端目录不完整且不是 git 安装"
        fi
    done
fi

# ── 8. 重启并等待 ─────────────────────────────────────────
wait_http() {
    local secs="$1" i code scheme
    say "  · 等待酒馆开始响应（最多 ${secs} 秒）…"
    for ((i=1; i<=secs; i++)); do
        # 云酒馆可能开了 HTTPS（本机自签证书）；Termux 是 HTTP。两种都试，只打本机。
        for scheme in https http; do
            code="$(curl -ksS -o /dev/null -w '%{http_code}' --max-time 2 "${scheme}://127.0.0.1:${PORT}/" 2>/dev/null || true)"
            case "$code" in
                2??|3??) return 0 ;;
            esac
        done
        if [ "$PLATFORM" = "termux" ] && [ -n "$SERVER_PID" ] && ! kill -0 "$SERVER_PID" 2>/dev/null; then
            return 1
        fi
        sleep 1
    done
    return 1
}

check_capabilities() {
    local tmp scheme code json_ok=0
    tmp="$(mktemp 2>/dev/null || echo "/tmp/stmd-status-$$.json")"
    for scheme in https http; do
        code="$(curl -ksS --max-time 12 -o "$tmp" -w '%{http_code}' "${scheme}://127.0.0.1:${PORT}/api/plugins/tavern-tools/status" 2>>"$LOG" || true)"
        if [ "$code" = "200" ]; then
            local report
            if report="$(node -e '
                const fs = require("fs");
                let j;
                try { j = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { process.exit(2); }
                if (!j || j.ok !== true || !j.capabilities) process.exit(2);
                const keys = ["dedupe", "avatar", "bgShrink", "personaAvatar"];
                let bad = 0;
                for (const key of keys) {
                    const c = j.capabilities[key] || {};
                    const label = c.label || key;
                    if (c.available === true) {
                        console.log("  ✓ " + label);
                    } else {
                        bad++;
                        console.log("  ✗ " + label + " 不可用" + (c.reason ? " —— " + c.reason : "（没有返回原因，可能是组件没装）"));
                    }
                }
                const av = j.capabilities.avatar;
                if (av && av.available === true && av.linked === false) console.log("  ⚠ 角色卡头像优化的符号链接没建好：public/avatar-display 缺失");
                console.log(bad ? "  ⚠ 有 " + bad + " 项图像 / 去重功能没装好；重新运行同一条一键命令会自动补装。" : "  ✓ 图像处理 / 去重相关能力全部可用。");
            ' "$tmp" 2>>"$LOG")"; then
                printf '%s\n' "$report" | tee -a "$LOG"
                json_ok=1
                break
            fi
        fi
        case "$code" in 000) continue ;; *) break ;; esac
    done
    rm -f "$tmp" 2>/dev/null || true
    if [ "$json_ok" -eq 0 ]; then
        say "  ⚠ 自动读取功能状态没有成功（HTTP ${code:-?}）。请到酒馆「测试中」看哪一项显示「后端不可用」，有就截图发给发布者。"
    fi
}

if [ "$PLATFORM" = "termux" ]; then
    step "启动服务并等待酒馆就绪"
    # 可选辅助服务（Python/Pillow 已在前面补齐）
    if bash "$HOME/.tavern-tools/services.sh" start >>"$LOG" 2>&1; then
        say "  ✓ 去重 / 预模糊辅助服务已启动"
    else
        say "  ⚠ 辅助服务没启动成功；核心功能不受影响，报错见日志"
    fi
    ST_LOG="$HOME/.tavern-tools/logs/st.log"
    mkdir -p "$(dirname "$ST_LOG")"
    TT_ST_LOG="$ST_LOG" nohup bash "$ST/start.sh" >>"$ST_LOG" 2>&1 < /dev/null &
    SERVER_PID=$!
    echo "$SERVER_PID" > "$HOME/st.pid"
    say "  · 酒馆正在后台启动，请不要关这个窗口…"
    if ! wait_http 240; then
        tail -n 15 "$ST_LOG" | tee -a "$LOG" >&2 || true
        fail "酒馆启动后一直没响应。日志在 $ST_LOG；请把这一屏和日志发给发布者。" 1 "$ST/start.sh"
    fi
    say "  ✓ 酒馆已启动：http://127.0.0.1:${PORT}/"
    ( command -v am >/dev/null 2>&1 && am start -a android.intent.action.VIEW -d "http://127.0.0.1:${PORT}/" >/dev/null 2>&1 ) || true
else
    step "重启云酒馆并等待就绪"
    prog=""
    if command -v supervisorctl >/dev/null 2>&1; then
        if supervisorctl status st:st_00 >/dev/null 2>&1; then
            prog="st:st_00"
        else
            prog="$(supervisorctl status 2>/dev/null | awk '$2=="RUNNING" && $1 ~ /^st:/ {print $1; exit}' || true)"
        fi
        if [ -z "$prog" ]; then
            prog="$(supervisorctl status 2>/dev/null | awk '$2=="RUNNING" && tolower($1) ~ /(tavern|silly)/ {print $1; exit}' || true)"
        fi
        if [ -n "$prog" ]; then
            say "  · supervisorctl restart $prog"
            supervisorctl restart "$prog" >>"$LOG" 2>&1
        fi
    fi
    if [ -z "$prog" ] && command -v systemctl >/dev/null 2>&1; then
        unit="$(systemctl list-units --type=service --all --no-legend --no-pager 2>/dev/null | awk '{print $1}' | grep -Ei 'sillytavern|tavern' | head -n 1 || true)"
        if [ -n "$unit" ]; then
            say "  · systemctl restart $unit"
            systemctl restart "$unit" >>"$LOG" 2>&1
            prog="$unit"
        fi
    fi
    if [ -z "$prog" ]; then
        fail "后端已经装好，但自动重启时找不到酒馆服务名。请在面板手动重启酒馆后刷新页面；把这一屏发给发布者。" 1
    fi
    if ! wait_http 150; then
        fail "酒馆重启后 150 秒内没有响应。请查看你的酒馆日志，并把这一屏发给发布者。" 1 "supervisorctl/systemctl restart"
    fi
    say "  ✓ 酒馆已重启并响应"
fi

step "安装后自检：图像 / 去重能力"
check_capabilities

# ── 10. 成功汇总 ──────────────────────────────────────────
FRONT_VER="?"
for d in "${front_paths[@]:-}"; do
    if [ -f "$d/manifest.json" ]; then
        FRONT_VER="$(node -e 'try{process.stdout.write(require(process.argv[1]).version||"?")}catch{}' "$d/manifest.json" 2>/dev/null || echo '?')"
    fi
done
if [ ${#front_paths[@]} -eq 0 ]; then
    d="$ST/data/default-user/extensions/ST-Model-Display"
    if [ -f "$d/manifest.json" ]; then
        FRONT_VER="$(node -e 'try{process.stdout.write(require(process.argv[1]).version||"?")}catch{}' "$d/manifest.json" 2>/dev/null || echo '?')"
    fi
fi

say ""
say "================ 全部完成 ================"
say "后端版本：$(tr -d '[:space:]' < "$REPO/VERSION" 2>/dev/null || echo ?)"
say "小美化集：${FRONT_VER}"
say "酒馆地址：http://127.0.0.1:${PORT}/"
say "接下来：到酒馆「扩展 → 小美化集 → 测试中」勾选「这台机器装了后端扩展」。"
if [ "$PLATFORM" = "termux" ]; then
    say "酒馆已在后台运行；可以关这个 Termux 窗口，但不要强制停止 Termux。"
fi
say "日志：$LOG"
say "如果出错，请把上面「一键脚本出错了」那一屏截图发给发布者。"
exit 0
