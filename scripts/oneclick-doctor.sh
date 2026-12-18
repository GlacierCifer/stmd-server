#!/usr/bin/env bash
# 小美化集 · 一键体检（只读诊断，不改任何东西）
#
# 用法（Android Termux / Linux 云酒馆）：
#   curl -fsSL <脚本地址> | bash
#   bash oneclick-doctor.sh [--st /path/to/SillyTavern]
#
# 会生成一份可截图的报告；同时保存到 $HOME/tavern-health-report.txt

set -uo pipefail

SCRIPT_TAG="doctor-2026-12-18"
REPORT="${ONECLICK_DOCTOR_REPORT:-$HOME/tavern-health-report.txt}"
if ! ( : > "$REPORT" ) 2>/dev/null; then
    REPORT="${TMPDIR:-/tmp}/tavern-health-report.txt"
    : > "$REPORT" 2>/dev/null || REPORT=""
fi
FAIL=0
WARN=0

say() { if [ -n "${REPORT:-}" ]; then printf '%s\n' "$*" | tee -a "$REPORT"; else printf '%s\n' "$*"; fi; }
ok() { say "  [OK]   $*"; }
warn() { WARN=$((WARN + 1)); say "  [!]    $*"; }
bad() { FAIL=$((FAIL + 1)); say "  [X]    $*"; }
info() { say "  [i]    $*"; }
section() { say ""; say "【$*】"; }
has() { command -v "$1" >/dev/null 2>&1; }

ST_ARG=""
while [ $# -gt 0 ]; do
    case "$1" in
        --st) [ $# -ge 2 ] || { echo "--st 后面需要酒馆目录"; exit 2; }; ST_ARG="$2"; shift 2 ;;
        -h|--help) sed -n '1,12p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "不认识的参数：$1"; exit 2 ;;
    esac
done

say "小美化集 · 一键体检报告"
say "脚本：${SCRIPT_TAG} · 只读诊断，不改动文件"
say "时间：$(date '+%Y-%m-%d %H:%M:%S %z' 2>/dev/null || date)"

if [[ "${PREFIX:-}" == *com.termux* || -n "${TERMUX_VERSION:-}" || "${HOME:-}" == /data/data/com.termux/* ]]; then
    PLATFORM=termux
elif [ "$(uname -s 2>/dev/null || echo unknown)" = "Linux" ]; then
    PLATFORM=linux
else
    say ""
    say "[X] 这个脚本支持 Android Termux 和 Linux 云酒馆。Windows 请用 PowerShell 版。"
    exit 2
fi

# ── Docker 官方四卷布局识别（只读）──────────────────────────
# 宿主机只看到 config/data/plugins/extensions；完整酒馆源码在容器内 /home/node/app。
# 下面这些函数不会改任何文件。
canon_dir() {
    if [ -d "$1" ]; then ( cd "$1" 2>/dev/null && pwd -P ); else printf '%s\n' "$1"; fi
}
looks_docker_st() {
    [ -d "$1/data" ] && [ -d "$1/plugins" ] && [ -f "$1/config/config.yaml" ] && [ ! -f "$1/server.js" ]
}
docker_config_source() {
    docker inspect -f '{{range .Mounts}}{{if eq .Destination "/home/node/app/config"}}{{.Source}}{{end}}{{end}}' "$1" 2>/dev/null || true
}
docker_containers_for_root() {
    local want="$1" c src
    want="$(canon_dir "$want/config")"
    while IFS= read -r c; do
        [ -n "$c" ] || continue
        src="$(docker_config_source "$c")"
        [ -n "$src" ] || continue
        if [ "$(canon_dir "$src")" = "$want" ]; then printf '%s\n' "$c"; fi
    done < <(docker ps --format '{{.Names}}' 2>/dev/null || true)
}
docker_auto_roots() {
    local c src root
    while IFS= read -r c; do
        [ -n "$c" ] || continue
        src="$(docker_config_source "$c")"
        [ -n "$src" ] || continue
        root="$(dirname -- "$src")"
        looks_docker_st "$root" || continue
        canon_dir "$root"
    done < <(docker ps --format '{{.Names}}' 2>/dev/null || true) | sort -u
}
docker_mount_matches() {
    local c="$1" dest="$2" want="$3" src
    src="$(docker inspect -f "{{range .Mounts}}{{if eq .Destination \"$dest\"}}{{.Source}}{{end}}{{end}}" "$c" 2>/dev/null || true)"
    [ -n "$src" ] && [ "$(canon_dir "$src")" = "$(canon_dir "$want")" ]
}

run_docker_doctor() {
    local DR="$1" DC="$2"
    local cfg="$DR/config/config.yaml" port="" cport="" mapped="" code="" started=""
    local ver="" stver="" nv="" pv="" front="" hook="" ep="" cfiles="" override=""

    section "0. Docker 部署识别"
    info "宿主机四目录：$DR"
    info "容器：$DC（$(docker --version 2>&1 | cut -d, -f1)）"
    info "平台：Linux Docker 宿主机"

    section "1. 四卷挂载与关键目录"
    if [ -d "$DR/config" ]; then ok "config/ 存在"; else bad "config/ 不存在：$DR/config"; fi
    if [ -d "$DR/data" ]; then ok "data/ 存在"; else bad "data/ 不存在：$DR/data"; fi
    if [ -d "$DR/plugins" ]; then ok "plugins/ 存在"; else bad "plugins/ 不存在：$DR/plugins"; fi
    if [ -d "$DR/extensions" ]; then ok "extensions/ 存在"; else warn "extensions/ 不存在（全局扩展卷可选）"; fi
    for pair in "/home/node/app/config|$DR/config|config" "/home/node/app/data|$DR/data|data" "/home/node/app/plugins|$DR/plugins|plugins"; do
        dest="${pair%%|*}"; rest="${pair#*|}"; want="${rest%%|*}"; label="${rest##*|}"
        if docker_mount_matches "$DC" "$dest" "$want"; then ok "容器 $dest ← 宿主机 $label/"; else bad "容器 $dest 没有挂到 $DR/$label（看 docker inspect 的 Mounts）"; fi
    done
    if docker_mount_matches "$DC" "/home/node/app/public/scripts/extensions/third-party" "$DR/extensions"; then
        ok "容器 public/scripts/extensions/third-party ← 宿主机 extensions/"
    else
        warn "extensions/ 没有挂到全局扩展目录（只用 data/<user>/extensions 也能装小美化集）"
    fi

    section "2. 酒馆本体与版本（容器内）"
    if docker exec -u 0 "$DC" sh -c 'test -f /home/node/app/server.js && test -d /home/node/app/src && test -f /home/node/app/package.json' >/dev/null 2>&1; then
        ok "容器内 /home/node/app 有 server.js / src / package.json"
    else
        bad "容器内 /home/node/app 看不到 server.js / src / package.json（不像官方镜像）"
    fi
    stver="$(docker exec -u 0 "$DC" node -p "require('/home/node/app/package.json').version" 2>/dev/null | tr -d '\r' || true)"
    nv="$(docker exec -u 0 "$DC" node -v 2>/dev/null | tr -d '\r' || true)"
    if [ -n "$stver" ]; then info "酒馆本体版本：$stver"; else warn "读不到酒馆版本"; fi
    if [ -n "$nv" ]; then ok "容器内 Node：$nv"; else bad "容器内 Node 跑不起来"; fi

    section "3. 插件与前端"
    if [ -f "$DR/plugins/tavern-tools/index.mjs" ]; then ok "插件桩：plugins/tavern-tools/index.mjs"; else bad "缺少插件桩：plugins/tavern-tools/index.mjs"; fi
    if [ -f "$DR/plugins/.tavern-tools/VERSION" ]; then
        ver="$(tr -d '[:space:]' < "$DR/plugins/.tavern-tools/VERSION" 2>/dev/null || true)"
        ok "后端程序：plugins/.tavern-tools（版本 ${ver:-?}）"
    else
        bad "缺少后端程序：plugins/.tavern-tools/VERSION"
    fi
    if [ -f "$DR/plugins/.tavern-tools-repo/install.mjs" ]; then
        ok "持久源码仓库：plugins/.tavern-tools-repo"
    else
        warn "没看到 plugins/.tavern-tools-repo（旧版安装可能不在持久卷里；重跑一键脚本可补）"
    fi
    if [ -f "$DR/plugins/.tavern-tools/docker-entrypoint.sh" ]; then
        ok "启动钩子文件：plugins/.tavern-tools/docker-entrypoint.sh"
    else
        warn "没有启动钩子文件（重建容器后不会自动重放补丁；重跑一键脚本可写）"
    fi
    front=""
    for fd in "$DR/data/default-user/extensions/ST-Model-Display" "$DR/extensions/ST-Model-Display" "$DR"/data/*/extensions/ST-Model-Display; do
        if [ -d "$fd" ]; then front="$fd"; break; fi
    done
    if [ -n "$front" ]; then
        pver="$(sed -nE 's/.*"version"[[:space:]]*:[[:space:]]*"([^"]+)".*/\1/p' "$front/manifest.json" 2>/dev/null | head -n1 || true)"
        ok "小美化集前端：$front（${pver:-版本读不到}）"
    else
        bad "没找到小美化集前端（data/default-user/extensions/ST-Model-Display 或 extensions/ST-Model-Display）"
    fi

    section "4. 配置、服务与能力"
    if grep -Eq '^[[:space:]]*enableServerPlugins[[:space:]]*:[[:space:]]*true' "$cfg" 2>/dev/null; then
        ok "config/config.yaml 的 enableServerPlugins: true"
    else
        bad "config/config.yaml 的 enableServerPlugins 不是 true（重启后服务端插件不会加载）"
    fi
    if docker exec -u 0 "$DC" python3 -c 'import PIL' >/dev/null 2>&1; then
        pv="$(docker exec -u 0 "$DC" python3 -c 'import PIL; print(PIL.__version__)' 2>/dev/null | tr -d '\r' || true)"
        ok "容器内 Python + Pillow 可用（${pv:-?}）：头像缩图 / 去重 / 背景压缩 / 预模糊"
        if docker exec -u 0 "$DC" sh -c 'for n in maintenance blur; do f=/home/node/app/plugins/.tavern-tools/state/$n.pid; [ -f "$f" ] && kill -0 "$(cat "$f")" 2>/dev/null || exit 1; done' >/dev/null 2>&1; then
            ok "辅助服务（维护 API :8931 / 预模糊 :8932）在运行"
        else
            warn "Python 可用但辅助服务没在运行：重跑一键脚本，或在容器里 bash /home/node/app/plugins/.tavern-tools/services.sh start"
        fi
    else
        warn "官方镜像没有 Python/Pillow：头像缩图 / 去重 / 背景压缩 / 预模糊不可用；可 docker build -f docker/Dockerfile 补上后再跑一键脚本"
    fi
    started="$(docker inspect -f '{{.State.StartedAt}}' "$DC" 2>/dev/null || true)"
    if [ -n "$started" ] && docker logs --since "$started" "$DC" 2>&1 | grep -q '\[tavern-tools\] ready'; then
        ok "本轮启动的容器日志有 [tavern-tools] ready"
    else
        bad "本轮启动的容器日志没有 [tavern-tools] ready（看 docker logs $DC）"
    fi
    ep="$(docker inspect -f '{{json .Config.Entrypoint}}' "$DC" 2>/dev/null || true)"
    cfiles="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$DC" 2>/dev/null | tr -d '\r' || true)"
    override=""
    if [ -n "$cfiles" ]; then
        info "compose 配置文件：$cfiles"
        case "$cfiles" in
            *,*|*$'\n'*) : ;;
            *docker-compose.yml) override="${cfiles%docker-compose.yml}docker-compose.override.yml" ;;
            *docker-compose.yaml) override="${cfiles%docker-compose.yaml}docker-compose.override.yaml" ;;
            *compose.yml) override="${cfiles%compose.yml}compose.override.yml" ;;
            *compose.yaml) override="${cfiles%compose.yaml}compose.override.yaml" ;;
        esac
        if [ -n "$override" ] && grep -q 'stmd-server docker entrypoint override' "$override" 2>/dev/null; then
            ok "compose override：$override"
        elif [ -n "$override" ]; then
            info "没看到本脚本生成的 compose override（$override）"
        fi
    else
        warn "容器不是 docker compose 管理的：没有 compose override；手动 entrypoint 见 README"
    fi
    case "$ep" in
        *tavern-tools/docker-entrypoint.sh*) ok "容器入口使用启动钩子（重建时自动重放已物化补丁）" ;;
        *)
            if [ -n "$override" ] && grep -q 'stmd-server docker entrypoint override' "$override" 2>/dev/null; then
                info "当前容器还是旧入口；override 已写好，下次 docker compose up -d 重建容器后启用启动钩子"
            else
                warn "容器入口不是启动钩子（重建容器后补丁不会自动重放；重跑一键脚本写入 override）"
            fi
            ;;
    esac
    hook="$DR/plugins/.tavern-tools/logs/docker-startup.log"
    if [ -f "$hook" ]; then info "启动钩子日志最后一行：$(tail -n 1 "$hook" 2>/dev/null | cut -c 1-160)"; fi

    section "5. 酒馆 Web"
    cport="$(sed -nE 's/^[[:space:]]*port:[[:space:]]*([0-9]+).*/\1/p' "$cfg" 2>/dev/null | head -n 1 || true)"
    [ -n "$cport" ] || cport=8000
    mapped="$(docker port "$DC" "${cport}/tcp" 2>/dev/null | head -n 1 | sed 's/.*://' || true)"
    if [ -n "$mapped" ] && has curl; then
        port="${mapped:-$cport}"
        code="$(curl -ksS -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:${port}/" 2>/dev/null || true)"
        case "$code" in
            2??|3??) ok "酒馆 Web 有响应（HTTP $code，127.0.0.1:$port）" ;;
            403) ok "酒馆 Web 有响应（HTTP 403：默认 whitelist 挡了宿主机来源，属正常）" ;;
            *) bad "酒馆 Web 在 127.0.0.1:$port 没有正常响应（HTTP ${code:-?}）" ;;
        esac
    else
        warn "看不到发布端口映射（docker port ${cport}/tcp）：可能只走反代网络；跳过本机 HTTP 探测"
    fi

    say ""
    say "================ 结论 ================"
    if [ "$FAIL" -eq 0 ]; then
        say "Docker 部署没有发现会卡住插件的问题。"
        say "如果面板仍有功能显示「后端不可用」，把上面输出一起发给发布者。"
    else
        say "发现 ${FAIL} 个问题（[X]），${WARN} 个提醒（[!]）。"
        say "可以先重跑一键安装脚本；不行请把这一屏（或报告文件）发给发布者。"
    fi
    say "报告文件：${REPORT:-（未能写入文件，请直接截图这一屏）}"
    if [ "$FAIL" -gt 0 ]; then return 1; fi
    return 0
}

DOCKER_ROOT=""
DOCKER_CONTAINER=""
if [ "$PLATFORM" = "linux" ] && has docker && docker ps >/dev/null 2>&1; then
    if [ -n "$ST_ARG" ] && looks_docker_st "$ST_ARG"; then
        DOCKER_ROOT="$(cd "$ST_ARG" && pwd -P)"
    elif looks_docker_st "$PWD"; then
        DOCKER_ROOT="$(pwd -P)"
    elif [ -z "$ST_ARG" ] && ! ( [ -f "$PWD/server.js" ] && [ -f "$PWD/config.yaml" ] && [ -d "$PWD/data" ] ); then
        _droots=()
        while IFS= read -r _r; do [ -n "$_r" ] && _droots+=("$_r"); done < <(docker_auto_roots)
        if [ ${#_droots[@]} -eq 1 ]; then
            DOCKER_ROOT="${_droots[0]}"
        elif [ ${#_droots[@]} -gt 1 ]; then
            say ""
            say "【1. Docker 酒馆目录】"
            warn "找到多个 Docker 酒馆目录，请 cd 到要检查的那个或用 --st 指定；下面按第一个检查"
            for _r in "${_droots[@]}"; do info "候选：$_r"; done
            DOCKER_ROOT="${_droots[0]}"
        fi
    fi
fi

if [ -n "$DOCKER_ROOT" ]; then
    DOCKER_CONTAINER="$(docker_containers_for_root "$DOCKER_ROOT" | head -n 1)"
    if [ -z "$DOCKER_CONTAINER" ]; then
        say ""
        say "【1. Docker 酒馆目录】"
        bad "找到了四目录 $DOCKER_ROOT，但没有正在运行、且把它挂到 /home/node/app/config 的容器。先 docker compose up -d 再体检。"
        say ""
        say "================ 结论 ================"
        say "发现 1 个问题（[X]）。"
        say "报告文件：${REPORT:-（未能写入文件，请直接截图这一屏）}"
        exit 1
    fi
    run_docker_doctor "$DOCKER_ROOT" "$DOCKER_CONTAINER"
    exit $?
fi

say ""
say "【0. 设备 / 系统】"
if [ "$PLATFORM" = "termux" ]; then
    maker="$(getprop ro.product.manufacturer 2>/dev/null || true)"
    model="$(getprop ro.product.model 2>/dev/null || true)"
    andver="$(getprop ro.build.version.release 2>/dev/null || true)"
    sdk="$(getprop ro.build.version.sdk 2>/dev/null || true)"
    tver="$(dumpsys package com.termux 2>/dev/null | sed -n 's/.*versionName=//p' | head -n 1 || true)"
    info "平台：Android Termux / 兼容安卓鸿蒙"
    info "设备：${maker} ${model} · Android ${andver}（SDK ${sdk}）· $(uname -m)"
    info "Termux：${TERMUX_VERSION:-未知版本}${tver:+ / app $tver} · PREFIX=${PREFIX:-?}"
else
    distro="$( . /etc/os-release 2>/dev/null || true; printf '%s' "${PRETTY_NAME:-unknown}" )"
    info "平台：Linux 云酒馆"
    info "系统：${distro} · $(uname -srm)"
    info "用户：$(id -un 2>/dev/null || echo ?)（uid $(id -u 2>/dev/null || echo ?)）"
    info "systemd：$(command -v systemctl 2>/dev/null || echo 无) · supervisorctl：$(command -v supervisorctl 2>/dev/null || echo 无)"
fi
info "主机名：$(hostname 2>/dev/null || echo ?) · HOME=$HOME"

looks_st() {
    [ -f "$1/server.js" ] && [ -f "$1/config.yaml" ] && [ -d "$1/data" ]
}

# ── 找酒馆目录（只读；找不到不猜）─────────────────────────
ST=""
if [ -n "$ST_ARG" ]; then
    if looks_st "$ST_ARG"; then ST="$(cd "$ST_ARG" && pwd -P)"; else
        say ""
        say "[X] 指定的酒馆目录不像根目录（缺 server.js / config.yaml / data）：$ST_ARG"
        exit 1
    fi
elif looks_st "$PWD"; then
    ST="$(pwd -P)"
fi

if [ -z "$ST" ]; then
    CAND=()
    for d in "$HOME/SillyTavern" "$HOME/sillytavern" "$HOME/SillyTavern-1.19.0" "$HOME/SillyTavern-1.19.1"; do
        if looks_st "$d"; then CAND+=("$(cd "$d" && pwd -P)"); fi
    done
    while IFS= read -r f; do
        d="$(dirname "$f")"
        if looks_st "$d"; then CAND+=("$d"); fi
    done < <(find "$HOME" -maxdepth 4 -type f -name server.js -not -path '*/node_modules/*' 2>/dev/null || true)
    for cw in /proc/[0-9]*/cwd; do
        if [ -r "$cw" ]; then
            d="$(readlink "$cw" 2>/dev/null || true)"
            if [ -n "$d" ] && looks_st "$d"; then CAND+=("$d"); fi
        fi
    done
    if [ ${#CAND[@]} -gt 0 ]; then
        mapfile -t CAND < <(printf '%s\n' "${CAND[@]}" | sort -u)
    fi
    if [ ${#CAND[@]} -eq 1 ]; then
        ST="${CAND[0]}"
    elif [ ${#CAND[@]} -gt 1 ]; then
        say ""
        say "【1. 酒馆目录】"
        warn "找到多个酒馆目录，下面的检查按第一个进行：${CAND[0]}"
        for d in "${CAND[@]}"; do info "候选：$d"; done
        ST="${CAND[0]}"
    fi
fi

if [ -z "$ST" ]; then
    say ""
    say "【1. 酒馆目录】"
    bad "没找到酒馆根目录（要有 server.js、config.yaml、data/）。请先安装并至少打开一次 SillyTavern。"
    say ""
    say "================ 结论 ================"
    say "未找到酒馆目录，无法继续检查。请把这一屏截图发给发布者。"
    exit 1
fi

say ""
say "【1. 酒馆目录】"
info "酒馆目录：$ST"

ST_VERSION=""
if [ -f "$ST/package.json" ]; then
    ST_VERSION="$(node -e 'try{process.stdout.write(String(require(process.argv[1]).version||""))}catch{}' "$ST/package.json" 2>/dev/null || true)"
fi
if [ -n "$ST_VERSION" ]; then info "酒馆本体版本：$ST_VERSION"; fi

case "$PLATFORM" in
    termux) ROOT="$HOME/.tavern-tools"; REPO="$ST/stmd-server" ;;
    linux) ROOT="${STMD_ROOT:-/opt/tavern-tools}"; REPO="${STMD_REPO:-/opt/stmd-server}" ;;
esac

# ── 依赖 ───────────────────────────────────────────────────
section "2. 依赖（酒馆不自带，需要机器上有）"
if has node; then
    nv="$(node -v 2>/dev/null || true)"
    nm="${nv#v}"; nm="${nm%%.*}"
    case "$nm" in
        ''|*[!0-9]*) bad "Node 版本读不出来（${nv:-无输出}）" ;;
        *) if [ "$nm" -ge 20 ]; then ok "Node $nv（≥20）"; else bad "Node $nv 太低，需要 ≥20（酒馆 1.19.1 要求）"; fi ;;
    esac
else
    bad "没有 Node（需要 ≥20；Termux：pkg install nodejs-lts）"
fi
if has npm; then ok "npm $(npm --version 2>/dev/null || true)"; else warn "没找到 npm；酒馆启动时 npm install 会失败"; fi
if has git; then ok "$(git --version 2>/dev/null || true)"; else bad "没有 git（拉源码/更新要用）"; fi
if has curl; then ok "$(curl --version 2>/dev/null | head -n 1 || true)"; else bad "没有 curl（一键脚本下载/检查要用）"; fi

PY=""
for c in python3 python; do
    if has "$c"; then
        if "$c" -c 'import sys; raise SystemExit(0 if sys.version_info[0] == 3 else 1)' >/dev/null 2>&1; then PY="$c"; break; fi
    fi
done
if [ -z "$PY" ]; then
    bad "找不到 Python 3（头像缩图 / 背景压缩 / 预模糊 / 去重会不可用）"
else
    ok "$("$PY" --version 2>&1 | head -n 1)（$PY）"
    if "$PY" -c 'import PIL' >/dev/null 2>&1; then
        pv="$("$PY" -c 'import PIL; print(PIL.__version__)' 2>/dev/null || true)"
        ok "Pillow ${pv:-可用}"
    else
        bad "Python 有了但 Pillow 没装 → 头像缩图 / 背景压缩 / 预模糊 / 去重会不可用"
    fi
fi

# ── 配置和路径 ─────────────────────────────────────────────
section "3. 配置 / 关键路径"
SPLINE="$(grep -E '^[[:space:]]*enableServerPlugins:' "$ST/config.yaml" 2>/dev/null | head -n 1 || true)"
SPVAL="$(printf '%s' "$SPLINE" | sed -E 's/^[^:]+:[[:space:]]*//; s/[[:space:]]+#.*$//; s/[[:space:]]*$//')"
if [ "$(printf '%s' "$SPVAL" | tr '[:upper:]' '[:lower:]')" = "true" ]; then
    ok "config.yaml 的 enableServerPlugins = true"
else
    bad "config.yaml 的 enableServerPlugins 不是 true（插件不会被加载；重跑一键脚本会自动开启）"
fi

PORT="$(sed -nE 's/^[[:space:]]*port:[[:space:]]*([0-9]+).*/\1/p' "$ST/config.yaml" 2>/dev/null | head -n 1)"
if ! [[ "${PORT:-}" =~ ^[0-9]+$ ]]; then PORT=8000; fi
info "酒馆端口（config.yaml）：$PORT"

MISSING=()
for item in \
    "server.js|server.js" "config.yaml|config.yaml" "data|data/" \
    "public/index.html|public/index.html" "public/script.js|public/script.js" \
    "public/scripts/backgrounds.js|public/scripts/backgrounds.js"; do
    rel="${item%%|*}"; label="${item#*|}"
    [ -e "$ST/$rel" ] || MISSING+=("$label")
done
if [ ${#MISSING[@]} -eq 0 ]; then
    ok "酒馆关键文件和补丁目标都在（server.js / data / config.yaml / public 三个目标）"
else
    bad "缺少酒馆关键文件或目录：${MISSING[*]}"
fi

if [ -d "$ST/node_modules" ]; then ok "酒馆 node_modules 已存在"; else warn "没看到 node_modules；start.sh 首次启动会 npm install，会比较久"; fi

if [ -f "$ST/plugins/tavern-tools/index.mjs" ]; then ok "插件桩 tavern-tools 已安装"; else bad "缺少 tavern-tools 插件桩（$ST/plugins/tavern-tools/index.mjs）→ 测试中整块不可用"; fi
if [ -f "$ROOT/services/plugins/tavern-tools/avatar/index.mjs" ]; then ok "头像优化模块已内置在 tavern-tools 主插件"; else bad "主插件缺少内置头像优化模块（$ROOT/services/plugins/tavern-tools/avatar）→ 角色卡头像优化不可用"; fi
if [ -e "$ST/plugins/tavern-avatar" ]; then warn "发现旧独立 tavern-avatar 插件残留；重跑最新一键安装器会备份并迁移它，否则会与内置模块重复"; fi
if [ -e "$ST/public/avatar-display" ]; then ok "public/avatar-display 链接/目录可用"; else warn "public/avatar-display 不存在 → 角色卡头像优化可能异常或不可用"; fi

FRONT_DIRS=()
for d in "$ST"/data/*/extensions/ST-Model-Display "$ST/public/scripts/extensions/third-party/ST-Model-Display"; do
    if [ -d "$d" ]; then FRONT_DIRS+=("$d"); fi
done
if [ ${#FRONT_DIRS[@]} -eq 0 ]; then
    bad "没找到前端扩展「小美化集」：data/<用户>/extensions/ST-Model-Display 或 public/scripts/extensions/third-party/ST-Model-Display"
else
    for d in "${FRONT_DIRS[@]}"; do
        fv="$(sed -nE 's/^[[:space:]]*"version":[[:space:]]*"([^"]+)".*/\1/p' "$d/manifest.json" 2>/dev/null | head -n 1)"
        if [ -f "$d/bundle.js" ] && [ -f "$d/style.css" ]; then
            ok "前端小美化集 ${fv:-版本未知}：$d"
        else
            warn "前端扩展目录存在但缺 bundle.js / style.css：$d"
        fi
    done
fi

if [ -d "$ROOT" ]; then
    rver="$(tr -d '[:space:]' < "$ROOT/VERSION" 2>/dev/null || true)"
    ok "后端程序目录存在：$ROOT（VERSION ${rver:-?}）"
else
    bad "后端程序目录不存在：$ROOT"
    rver=""
fi
MISSING_ROOT=()
for rel in services/plugins/tavern-tools/index.mjs services/bg-shrink.py services/maintenance-api.py services/tt-blur.py services/plugins/tavern-tools/materialize.mjs; do
    [ -e "$ROOT/$rel" ] || MISSING_ROOT+=("$rel")
done
if [ ${#MISSING_ROOT[@]} -eq 0 ]; then
    ok "后端关键文件齐全"
elif [ -d "$ROOT" ]; then
    bad "后端程序目录缺文件：${MISSING_ROOT[*]}"
fi

if [ -d "$REPO/.git" ]; then
    rrepo="$(tr -d '[:space:]' < "$REPO/VERSION" 2>/dev/null || true)"
    if [ -n "$rrepo" ] && [ -f "$REPO/install.mjs" ]; then
        ok "后端源码仓库：$REPO（VERSION $rrepo）"
        if [ -n "${rver:-}" ] && [ "$rver" != "$rrepo" ]; then
            warn "已装后端版本 $rver 与源码 VERSION $rrepo 不一致 → 重跑一键脚本"
        fi
    else
        bad "后端源码仓库不完整（有 .git 但缺少 VERSION 或 install.mjs，通常是首次拉取中断）；重跑最新一键脚本会自动备份旧目录并重新克隆"
    fi
elif [ -d "$REPO" ]; then
    warn "后端源码目录存在但不是 git 仓库：$REPO（更新会卡住）"
else
    warn "没找到后端源码仓库：$REPO（缺 stmd-server 时一键脚本会自动 clone）"
fi

if [ -w "$ST" ] && [ -w "$ST/data" ] && [ -w "$ST/plugins" ]; then ok "酒馆目录可写（plugins / data）"; else bad "酒馆目录不可写：需要检查文件权限/所有者"; fi
avail="$(df -Pk "$ST" 2>/dev/null | awk 'NR==2 {print $4}' || true)"
case "${avail:-}" in
    ''|*[!0-9]*) ;;
    *) if [ "$avail" -lt 204800 ]; then warn "磁盘剩余 $((avail / 1024)) MB，偏少"; else ok "磁盘剩余 $((avail / 1024)) MB"; fi ;;
esac

if [ -f "$ROOT/services/plugins/tavern-tools/materialize.mjs" ] && has node; then
    MJ="$(node "$ROOT/services/plugins/tavern-tools/materialize.mjs" --patches status --json --root "$ROOT" --st "$ST" 2>/dev/null || true)"
    if [ -n "$MJ" ]; then
        MSG="$(printf '%s' "$MJ" | node -e '
const fs = require("fs");
const m = JSON.parse(fs.readFileSync(0, "utf8"));
const counts = {};
for (const f of (m.files || [])) counts[f.state] = (counts[f.state] || 0) + 1;
const states = Object.entries(counts).map(([k, v]) => k + ":" + v).join(" ");
const gate = m.gate && m.gate.ok ? "OK" : "BLOCKED";
console.log("gate=" + gate + " · " + states + " · 酒馆 " + (m.stVersion || "?"));
' 2>/dev/null || true)"
        if [ -n "$MSG" ]; then
            case "$MSG" in gate=OK*) ok "物化补丁状态：$MSG" ;; *) warn "物化补丁状态：$MSG（升级/补丁可能冲突）" ;; esac
        else
            warn "读不准物化补丁状态（materialize status 输出无法解析）"
        fi
    else
        warn "读不到物化补丁状态（materialize.mjs 没返回 JSON）"
    fi
elif [ -d "$ROOT" ]; then
    warn "找不到物化工具（materialize.mjs），无法检查补丁目标状态"
fi

# ── 端口 / 后端能力 ───────────────────────────────────────
section "4. 服务 / 后端能力"
ST_CODE=000
if has curl; then
    for scheme in https http; do
        ST_CODE="$(curl -ksS --max-time 5 -o /dev/null -w '%{http_code}' "${scheme}://127.0.0.1:${PORT}/" 2>/dev/null || true)"
        case "$ST_CODE" in 2??|3??|4??) break ;; esac
    done
    case "$ST_CODE" in
        2??|3??) ok "酒馆 Web 有响应（HTTP $ST_CODE）" ;;
        4??) ok "酒馆 Web 有响应（HTTP $ST_CODE，可能需要登录）" ;;
        *) bad "本机酒馆端口 $PORT 没有响应（HTTP ${ST_CODE:-?}）：酒馆没在运行、端口改了、或有登录/反代问题" ;;
    esac
fi

if has curl && has node; then
    TMP_STATUS="$(mktemp 2>/dev/null || echo "/tmp/stmd-doctor-$$.json")"
    STATUS_CODE=000
    for scheme in https http; do
        STATUS_CODE="$(curl -ksS --max-time 12 -o "$TMP_STATUS" -w '%{http_code}' "${scheme}://127.0.0.1:${PORT}/api/plugins/tavern-tools/status" 2>/dev/null || true)"
        case "$STATUS_CODE" in 000) continue ;; *) break ;; esac
    done
    if [ "$STATUS_CODE" = "200" ]; then
        CAPOUT="$(node -e '
const fs = require("fs");
const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const c = j.capabilities || {};
const keys = Object.keys(c);
const core = ["dedupe", "avatar", "bgShrink", "personaAvatar"];
let good = 0;
const coreBad = [];
const others = [];
for (const key of keys) {
    const v = c[key] || {};
    if (v.available === true) { good++; continue; }
    const label = v.label || key;
    const reason = v.reason || "没有返回原因（可能缺组件）";
    if (core.includes(key)) coreBad.push("  [X]    " + label + " 不可用 —— " + reason);
    else others.push(label + "（" + reason + "）");
}
console.log("  [i]    后端上报能力：" + good + "/" + keys.length + " 项可用");
for (const line of coreBad) console.log(line);
if (others.length) console.log("  [i]    其他不可用能力（可能是手动模式/权限限制）：" + others.join("；"));
if (!coreBad.length) console.log("  [OK]   图像 / 去重相关四项能力都可用");
' "$TMP_STATUS" 2>/dev/null || true)"
        if [ -n "$CAPOUT" ]; then
            printf '%s\n' "$CAPOUT" | tee -a "$REPORT"
            CBAD="$(printf '%s\n' "$CAPOUT" | grep -c '^  \[X\]' || true)"
            FAIL=$((FAIL + ${CBAD:-0}))
        else
            warn "状态接口返回 200，但能力 JSON 解析失败"
        fi
    elif [ "$STATUS_CODE" = "403" ]; then
        info "后端状态接口返回 403（可能需要登录）。请登录酒馆，在「测试中」面板看哪些功能是「后端不可用」。"
    else
        warn "读不到后端能力状态（HTTP ${STATUS_CODE:-?}）。请到「测试中」面板查看红色标记。"
    fi
    rm -f "$TMP_STATUS" 2>/dev/null || true
fi

# ── 下载源 ─────────────────────────────────────────────────
section "5. 下载源 / 可能卡住的地方"
if [ "$PLATFORM" = "termux" ] && has curl; then
    SRC_FILE="${PREFIX:-/data/data/com.termux/files/usr}/etc/apt/sources.list"
    if [ -f "$SRC_FILE" ]; then
        MURL="$(awk '/^[[:space:]]*deb[[:space:]]/ { print $2; exit }' "$SRC_FILE" 2>/dev/null || true)"
        info "Termux 当前软件源：${MURL:-?}"
        if [ -n "$MURL" ]; then
            MC="$(curl -sSIL --max-time 12 -o /dev/null -w '%{http_code}' "$MURL/dists/stable/InRelease" 2>/dev/null || true)"
            case "$MC" in
                2??) ok "当前 Termux 软件源可以访问" ;;
                *) warn "当前 Termux 软件源暂时不可达（HTTP ${MC:-?}）；一键安装脚本会自动换国内镜像重试" ;;
            esac
        fi
    else
        warn "没找到 Termux 的 sources.list"
    fi
else
    info "未测试外网（避免体检等太久）；更新时直连 GitHub 失败可重跑一键脚本自动换镜像"
fi

say ""
say "================ 结论 ================"
if [ "$FAIL" -eq 0 ]; then
    say "没有发现会卡住安装 / 功能的问题。"
else
    say "发现 ${FAIL} 个问题（[X]），${WARN} 个提醒（[!]）。"
fi
if [ "$FAIL" -gt 0 ]; then
    say "可以先重跑一键安装脚本；不行请把这一屏（或报告文件）截图发给发布者。"
else
    say "如果面板仍有功能显示「后端不可用」，把上面能力列表那一屏一起发给发布者。"
fi
say "报告文件：${REPORT:-（未能写入文件，请直接截图这一屏）}"

if [ "$PLATFORM" = "termux" ] && [ -n "${REPORT:-}" ]; then
    for dest in "$HOME/storage/downloads" "/sdcard/Download" "/storage/emulated/0/Download"; do
        if [ -d "$dest" ] && [ -w "$dest" ]; then
            if cp "$REPORT" "$dest/tavern-health-report.txt" 2>/dev/null; then
                say "已另存到：$dest/tavern-health-report.txt"
                break
            fi
        fi
    done
fi

if [ "$FAIL" -gt 0 ]; then exit 1; fi
exit 0
