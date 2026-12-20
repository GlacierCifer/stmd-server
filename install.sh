#!/usr/bin/env bash
#
# stmd-server —— 酒馆自建后端工具：一键安装 / 检查 / 卸载
#
#   bash install.sh                 # 装：服务 + systemd + nginx 片段 + 酒馆插件
#   bash install.sh --check         # 只体检，什么都改
#   bash install.sh --dry-run       # 只打印将要做什么
#   bash install.sh --uninstall     # 摘掉 systemd/nginx/插件（数据保留）
#   bash install.sh --update        # git pull 后重跑安装
#   bash install.sh --patches status|materialized|off   # 源码物化：看状态 / 写入 / 还原
#   bash install.sh --upgrade-tavern [--tag 1.19.2 | --branch release|staging] [--no-restart]
#       升级酒馆：先还原物化 → 要求输入 true → 检出目标版本 → 必要时重装依赖 → 重新物化 → 重启
#
# 常用覆盖：--st /path/to/SillyTavern   --user default-user   --blur-token <随机串>
#
set -euo pipefail

REPO_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
VERSION=$(tr -d '[:space:]' < "$REPO_DIR/VERSION")

ROOT="${STMD_ROOT:-/opt/tavern-tools}"
ST="${TT_ST:-}"
USER_DIR="${TT_USER:-default-user}"
BLUR_TOKEN="${TT_BLUR_TOKEN:-}"
HTPASSWD="${TT_HTPASSWD:-/etc/nginx/tavern.htpasswd}"
NGINX_SITE="${TT_NGINX_SITE:-/etc/nginx/sites-available/tavern}"

MODE=install
DRY=0
NO_NGINX=0
NO_CONFIG=0
PURGE=0
PATCHES_MODE=""
REPLACE_EXTERNAL=""
ASSUME_YES=0
TAVERN_TARGET=""
NO_RESTART=0

MARK_BEGIN="# >>> stmd-server >>>"
MARK_END="# <<< stmd-server <<<"

log()  { printf '\033[36m==>\033[0m %s\n' "$*"; }
ok()   { printf '\033[32m OK \033[0m %s\n' "$*"; }
warn() { printf '\033[33m  ! \033[0m %s\n' "$*"; }
die()  { printf '\033[31mERR \033[0m %s\n' "$*" >&2; exit 1; }

# 数 status --json 里某个 state 出现了几次。
# 必须自己吞掉「零命中」的退出码：`set -o pipefail` 下 grep 没匹配会返回 1，
# 直接写 `x=$(... | grep -o ... | wc -l)` 会让整个脚本在「源码是原版」这种最常见的情况下静默退出。
count_state() {
    printf '%s' "${1:-}" | grep -o "\"state\": *\"$2\"" | wc -l | tr -d ' ' || true
}

usage() {
    sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
}

while [ $# -gt 0 ]; do
    case "$1" in
        --check)      MODE=check ;;
        --uninstall)  MODE=uninstall ;;
        --update)     MODE=update ;;
        --dry-run|-n) DRY=1 ;;
        --no-nginx)   NO_NGINX=1 ;;
        --no-config)  NO_CONFIG=1 ;;
        --purge)      PURGE=1 ;;
        --st)         ST="${2:?--st 需要路径}"; shift ;;
        --user)       USER_DIR="${2:?--user 需要用户名}"; shift ;;
        --blur-token) BLUR_TOKEN="${2:?--blur-token 需要值}"; shift ;;
        --root)       ROOT="${2:?--root 需要路径}"; shift ;;
        --patches)    PATCHES_MODE="${2:?--patches 需要 status/materialized/off}"; MODE=patches; shift ;;
        --replace-external) REPLACE_EXTERNAL="${2:?--replace-external 需要逗号分隔的目标路径}"; shift ;;
        --upgrade-tavern) MODE=upgrade-tavern ;;
        --tag)        TAVERN_TARGET="tag:$2"; shift ;;
        --branch)     TAVERN_TARGET="branch:$2"; shift ;;
        --no-restart) NO_RESTART=1 ;;
        --yes|-y)     ASSUME_YES=1 ;;
        -h|--help)    usage ;;
        *)            die "未知参数：$1（用 --help 看用法）" ;;
    esac
    shift
done

run() {
    if [ "$DRY" = 1 ]; then
        printf '    [dry] %s\n' "$*"
        return 0
    fi
    "$@"
}

# ── 前置检查 ────────────────────────────────────────────────

need_root() {
    [ "$(id -u)" = 0 ] || die "需要 root（systemd 单元和 nginx 配置要写系统目录）"
}

# 这个目录像不像酒馆根：有 server.js、有 data/。不认版本号，1.12 / 1.19 / 以后都行。
looks_like_st() {
    [ -n "${1:-}" ] && [ -f "$1/server.js" ] && [ -d "$1/data" ]
}

detect_st() {
    if [ -z "$ST" ]; then
        # 1) 在酒馆目录里打开终端再跑：最常见的姿势，也支持任意安装路径 / 任意版本。
        if looks_like_st "$PWD"; then
            ST="$PWD"
        # 2) 仓库被 clone 在酒馆目录里（<ST>/stmd-server）：脚本的上一级就是酒馆。
        elif looks_like_st "$(dirname "$REPO_DIR")"; then
            ST="$(cd "$(dirname "$REPO_DIR")" && pwd)"
        fi
        # 3) 老位置兜底：/root/SillyTavern-* /opt/SillyTavern-*，按版本从新到旧。
        #    （排除 backup / copy：全量 cp -a 出来的副本同样有 server.js + data/）
        if [ -z "$ST" ]; then
            for d in $(ls -d /root/SillyTavern-* /opt/SillyTavern-* 2>/dev/null | sort -V -r); do
                case "$(basename "$d")" in
                    *backup*|*bak*|*copy*|*old*|*changes*) continue ;;
                esac
                if looks_like_st "$d"; then ST="$d"; break; fi
            done
        fi
    fi
    [ -n "$ST" ] || die "没找到酒馆目录：请在酒馆目录（能看到 server.js 的那层）里打开终端再运行，或用 --st /path/to/SillyTavern 指定"
    [ -d "$ST" ] || die "酒馆目录不存在：$ST"
    ST="$(cd "$ST" && pwd)"
    [ -f "$ST/server.js" ] || die "$ST 看起来不是酒馆目录（缺 server.js）"
    [ -d "$ST/data/$USER_DIR" ] || die "$ST/data/$USER_DIR 不存在，检查 --user"
    ok "酒馆目录：$ST（用户：$USER_DIR）"
}

# ── 源码物化（--patches）────────────────────────────────────
# 酒馆源码被改过时，直接 git pull 升级会冲突，所以 --check 要提醒；--patches 负责真的写/还原。
patch_tool() {
    # 优先用当前源码库里的最新规则；不能只换安装器外壳却执行 ROOT 里的旧引擎。
    if [ -f "$REPO_DIR/services/plugins/tavern-tools/materialize.mjs" ]; then
        printf '%s/services/plugins/tavern-tools/materialize.mjs' "$REPO_DIR"
    else
        printf '%s/services/plugins/tavern-tools/materialize.mjs' "$ROOT"
    fi
}

run_patches() {
    local mode="$1" tool
    shift
    tool=$(patch_tool)
    [ -f "$tool" ] || die "找不到物化工具 $tool（先跑一次不带 --patches 的安装）"
    local args=(--patches "$mode" --root "$ROOT" --st "$ST")
    [ -d "$REPO_DIR/upstream" ] && args+=(--originals-dir "$REPO_DIR/upstream")
    [ "$DRY" = 1 ] && args+=(--dry-run)
    [ "$#" -gt 0 ] && args+=("$@")
    log "源码物化：$mode"
    if node "$tool" "${args[@]}"; then
        case "$mode" in
            materialized) ok "已写进酒馆源码（前端刷新页面生效；src/** 需要重启酒馆）" ;;
            off)          ok "源码还原流程完成（跳过项看上面报告；刷新页面，src/** 要重启酒馆）" ;;
            *)            ok "状态见上" ;;
        esac
    else
        warn "没完成，看上面输出（多半是版本闸门 / 文件被外部改过 / 备份缺失）"
        return 1
    fi
}

check_materialized() {
    local tool; tool=$(patch_tool)
    [ -f "$tool" ] || return 0
    local out patched unmanaged modified dirty
    out=$(node "$tool" --patches status --json --root "$ROOT" --st "$ST" 2>/dev/null || true)
    patched=$(count_state "$out" patched)
    unmanaged=$(count_state "$out" unmanaged)
    modified=$(count_state "$out" modified)
    dirty=$((patched + unmanaged + modified))
    if [ "$dirty" -gt 0 ]; then
        warn "有 $dirty 个酒馆源文件不是原版（已物化 $patched · 找不到备份 $unmanaged · 被外部改过 $modified）："
        warn "  ⚠️ 升级酒馆之前必须先关掉总开关（面板「补丁总开关」→ 关闭，或 bash install.sh --patches off）"
        warn "  ⚠️ 升级完成后要在新版上重新适配，适配期间这些优化都用不了（多久看竺笋有没有在偷懒）"
        if [ "$unmanaged" -gt 0 ]; then
            warn "  ⚠️ 有 $unmanaged 个文件被改过但找不到备份：--patches off 会拒绝动它们，要先手工 git checkout"
        fi
    else
        ok "酒馆源码是原版（没有物化残留）"
    fi
}

check_deps() {
    command -v python3 >/dev/null || die "缺 python3"
    python3 -c 'import PIL' 2>/dev/null || die "缺 Pillow：apt-get install -y python3-pil"
    command -v systemctl >/dev/null || die "这台机器没有 systemd，本脚本装不了服务"
    if [ "$NO_NGINX" = 0 ] && [ -f "$NGINX_SITE" ]; then
        command -v nginx >/dev/null || warn "有站点配置但没有 nginx 命令，跳过 nginx 步骤"
    fi
    ok "依赖齐全（python3 / Pillow / systemd）"
}

ensure_token() {
    if [ -n "$BLUR_TOKEN" ]; then
        ok "blur 前缀（命令行指定）：$BLUR_TOKEN"
        return 0
    fi
    if [ -f "$ROOT/.blur-token" ]; then
        BLUR_TOKEN=$(cat "$ROOT/.blur-token")
        ok "blur 前缀（沿用 $ROOT/.blur-token）：$BLUR_TOKEN"
        return 0
    fi
    # 再退一步：从现有 nginx 站点里沿用旧前缀。
    # 重装时如果这里随机生成新的，App 里的常量（/tt-blur-<token>/）就对不上了。
    if [ -f "$NGINX_SITE" ]; then
        local existing
        existing=$(grep -oE '/tt-blur-[A-Za-z0-9]+/' "$NGINX_SITE" | head -1 | sed -e 's#/tt-blur-##' -e 's#/##' || true)
        if [ -n "$existing" ]; then
            BLUR_TOKEN="$existing"
            ok "blur 前缀（沿用 nginx 里的）：$BLUR_TOKEN"
            return 0
        fi
    fi
    BLUR_TOKEN=$(head -c 5 /dev/urandom | od -An -tx1 | tr -d ' \n')
    ok "blur 前缀（新生成）：$BLUR_TOKEN"
}

# ── 安装 ────────────────────────────────────────────────────

install_files() {
    log "安装文件到 $ROOT（版本 $VERSION）"
    run mkdir -p "$ROOT/services" "$ROOT/backup" "$ROOT/cache" "$ROOT/state"
    if [ "$DRY" = 0 ]; then
        cp -a "$REPO_DIR/services/." "$ROOT/services/"
        # 0.8.52 起实时后端从源码查看器改成控制台日志；cp -a 不删旧文件，升级时清掉已废弃的 code-viewer。
        if [ -e "$ROOT/services/plugins/tavern-tools/code-viewer.mjs" ]; then
            rm -f "$ROOT/services/plugins/tavern-tools/code-viewer.mjs"
            log "已清理废弃文件 code-viewer.mjs"
        fi
        # 运行时补丁引擎必须放在 <root>/boot：插件按 ../../../boot/engine.mjs 找它，
        # 启动命令也用 --import file://<root>/boot/register.mjs
        if [ -d "$REPO_DIR/services/plugins/tavern-tools/boot" ]; then
            mkdir -p "$ROOT/boot"
            cp -a "$REPO_DIR/services/plugins/tavern-tools/boot/." "$ROOT/boot/"
        fi
        # 酒馆前端补丁（iOS 修复）：插件从 <root>/patches/ios 读，必须一起装上
        if [ -d "$REPO_DIR/patches" ]; then
            mkdir -p "$ROOT/patches"
            cp -a "$REPO_DIR/patches/." "$ROOT/patches/"
        fi
        # 受信官方原版快照：备份损坏/丢失时按精确版本校验恢复。
        if [ -d "$REPO_DIR/upstream" ]; then
            mkdir -p "$ROOT/upstream"
            cp -a "$REPO_DIR/upstream/." "$ROOT/upstream/"
        fi
        cp -a "$REPO_DIR/VERSION" "$ROOT/VERSION"
        [ -f "$REPO_DIR/README.md" ] && cp -a "$REPO_DIR/README.md" "$ROOT/README.md"
        printf '%s' "$BLUR_TOKEN" > "$ROOT/.blur-token"
        # 记录安装来源：面板上的「后端更新」靠它找到 git 仓库
        printf '{"repoDir":"%s","version":"%s","installedAt":"%s"}\n' "$REPO_DIR" "$VERSION" "$(date -Iseconds)" > "$ROOT/.update.json"
        chmod +x "$ROOT"/services/*.py 2>/dev/null || true
        # 入口命令：升级酒馆统一走它（先还原物化 + 要 true 确认），避免忘了关总开关就 git pull
        if [ -d /usr/local/bin ]; then
            cat > /usr/local/bin/stmd-upgrade <<WRAP
#!/usr/bin/env bash
# 由 stmd-server 安装：升级酒馆前先还原物化，输入 true 才真正升级。
exec bash "$REPO_DIR/install.sh" --upgrade-tavern "\$@"
WRAP
            chmod +x /usr/local/bin/stmd-upgrade
        fi
    fi
    ok "文件就位"
}

install_plugin() {
    log "挂载酒馆服务端插件"
    run mkdir -p "$ST/plugins"
    # 以前是软链。实测：后端目录被删掉时，软链会让酒馆的插件加载循环整体抛错
    # （"Plugin loading failed."），排在它后面的插件一起被跳过。
    # 改成「桩插件」：后端不在就只打一行警告，酒馆与其他插件照常。
    if [ "$DRY" = 1 ]; then
        printf '    [dry] 写入桩插件：%s/plugins/tavern-tools/index.mjs → %s\n' "$ST" "$ROOT"
        return 0
    fi
    run rm -rf "$ST/plugins/tavern-tools"
    run mkdir -p "$ST/plugins/tavern-tools"
    cat > "$ST/plugins/tavern-tools/index.mjs" <<PLUGIN
/**
 * 桩插件：真正的实现装在 $ROOT 下，这里只做转发。
 *
 * 为什么不用软链：软链断掉时酒馆的插件加载会整体失败，连累同目录其他插件；
 * 桩插件把 import 包在 try 里，后端不在也不会影响酒馆启动。
 */
export const info = {
    id: 'tavern-tools',
    name: 'Tavern Tools',
    description: '自建后端控制面（后端不在时自动跳过，不影响酒馆与其他插件）。',
};

const TARGET = '$ROOT/services/plugins/tavern-tools/index.mjs';

export async function init(router) {
    try {
        const mod = await import(TARGET);
        return await mod.init(router);
    } catch (error) {
        console.warn('[tavern-tools] 后端不在（' + (error && error.message ? error.message : error) + '），控制面跳过；酒馆其余功能不受影响。');
        return () => {};
    }
}
PLUGIN
    ok "插件桩：$ST/plugins/tavern-tools/index.mjs → $ROOT/services/plugins/tavern-tools"
    # 0.8.70 起头像优化已合并进 tavern-tools 主插件，不再向 plugins 写第二个插件。
    # 记下实际 Python，供独立 CLI/运行期兜底；主插件桩也会设置 TT_PYTHON。
    python3 -c 'import sys; print(sys.executable)' > "$ROOT/state/avatar-python.txt"
    log "迁移旧版独立头像插件并更新页面注入（如果存在）"
    run node "$ROOT/services/plugins/tavern-tools/avatar/cli.mjs" migrate-legacy --st "$ST" --user "$USER_DIR" --root "$ROOT"
    run node "$ROOT/services/plugins/tavern-tools/avatar/cli.mjs" inject --st "$ST" --user "$USER_DIR" --root "$ROOT"
    warn "插件要重启酒馆才生效（supervisorctl restart st:st_00 或你自己管理进程的方式）"
}

# 调整酒馆自己的备份配置：清理器要「原料」，所以让酒馆多留一些，最终份数由清理器决定。
# 只改两行、保留注释；改完用酒馆自带的 js-yaml 校验，解析不过就还原。
tune_config() {
    local cfg="$ST/config.yaml"
    if [ "$NO_CONFIG" = 1 ]; then
        warn "跳过 config 调整（--no-config）"
        return 0
    fi
    [ -f "$cfg" ] || { warn "没有 $cfg，跳过 config 调整"; return 0; }
    log "调整酒馆备份配置：$cfg"
    local backup="$ROOT/backup/config.yaml.$(date +%Y%m%d-%H%M%S)"
    if [ "$DRY" = 1 ]; then
        printf '    [dry] 备份到 %s，并把 numberOfBackups 设为 20、maxTotalBackups 设为 200\n' "$backup"
        return 0
    fi
    cp -a "$cfg" "$backup"
    # ST 1.19.1 的默认 config.yaml 是 enableServerPlugins: false；不打开它，装好的 server plugin 不会被加载。
    if grep -Eq '^[[:space:]]*enableServerPlugins[[:space:]]*:[[:space:]]*true([[:space:]]|$)' "$cfg"; then
        :
    elif grep -Eq '^[[:space:]]*enableServerPlugins[[:space:]]*:' "$cfg"; then
        sed -i -E 's/^[[:space:]]*enableServerPlugins[[:space:]]*:.*/enableServerPlugins: true/' "$cfg"
        ok "config：已开启 enableServerPlugins"
    else
        printf '\nenableServerPlugins: true\n' >> "$cfg"
        ok "config：已补上并开启 enableServerPlugins"
    fi
    python3 - "$cfg" <<'PY'
import re, sys
path = sys.argv[1]
text = open(path, encoding='utf-8').read()
lines = text.split('\n')
in_backups = False
changed = 0
for i, line in enumerate(lines):
    if re.match(r'^backups:\s*$', line):
        in_backups = True
        continue
    if in_backups and re.match(r'^[A-Za-z_]', line):
        in_backups = False
    if not in_backups:
        continue
    if re.match(r'^\s+numberOfBackups:\s*-?\d+', line):
        lines[i] = re.sub(r'numberOfBackups:\s*-?\d+', 'numberOfBackups: 20', line)
        changed += 1
    elif re.match(r'^\s+maxTotalBackups:\s*-?\d+', line):
        lines[i] = re.sub(r'maxTotalBackups:\s*-?\d+', 'maxTotalBackups: 200', line)
        changed += 1
open(path, 'w', encoding='utf-8').write('\n'.join(lines))
print('changed lines:', changed)
PY
    # 校验器优先用酒馆的生产依赖 yaml（1.19.1 的 dependencies 里只有它；js-yaml 是 dev 包，
    # npm install --omit=dev 之后根本不存在）。两个都没有时就跳过校验：没装成模块不是配置写坏了，
    # 不能因为"校验器缺失"把整个安装 die 在 systemd / nginx 之前，还留下装一半的状态。
    local yaml_mod=""
    if [ -f "$ST/node_modules/yaml/package.json" ]; then
        yaml_mod="yaml"
    elif [ -f "$ST/node_modules/js-yaml/package.json" ]; then
        yaml_mod="js-yaml"
    fi
    if [ -n "$yaml_mod" ]; then
        if ! node -e "const m=require(process.argv[1]+'/node_modules/'+process.argv[3]);(m.parse||m.load)(require('fs').readFileSync(process.argv[2],'utf8'))" "$ST" "$cfg" "$yaml_mod" >/dev/null 2>&1; then
            cp -a "$backup" "$cfg"
            die "改完 config.yaml 解析失败，已还原（$backup）"
        fi
    else
        warn "找不到 yaml 模块，跳过 config.yaml 解析校验（已备份到 $backup）"
    fi
    ok "config：numberOfBackups=20 / maxTotalBackups=200（备份 $backup）"
    warn "config 改动要重启酒馆才生效"
}

render_systemd() {
    log "写入 systemd 单元"
    if [ "$DRY" = 0 ]; then
        for f in "$REPO_DIR"/systemd/*.in; do
            out="/etc/systemd/system/$(basename "$f" .in)"
            sed -e "s|__ROOT__|$ROOT|g" \
                -e "s|__ST__|$ST|g" \
                -e "s|__USER__|$USER_DIR|g" \
                -e "s|__BLUR_TOKEN__|$BLUR_TOKEN|g" \
                "$f" > "$out"
        done
    fi
    run systemctl daemon-reload
    run systemctl enable tavern-blur.service tavern-maintenance.service
    # enable --now 对「已经在跑」的服务是空操作：代码更新后必须 restart 才会加载新脚本
    run systemctl restart tavern-blur.service tavern-maintenance.service
    run systemctl enable --now tt-bg-shrink.path tt-bg-shrink.timer
    ok "服务已启用并重启（代码更新后才会生效）"
}

render_block() {
    sed -e "s|__BLUR_TOKEN__|$BLUR_TOKEN|g" -e "s|__HTPASSWD__|$HTPASSWD|g" \
        "$REPO_DIR/nginx/tavern-locations.conf.in"
}

apply_nginx() {
    if [ "$NO_NGINX" = 1 ] || [ ! -f "$NGINX_SITE" ]; then
        warn "跳过 nginx（没配置或 --no-nginx）"
        return 0
    fi
    log "插入 nginx 片段：$NGINX_SITE"
    local backup="$ROOT/backup/nginx-$(date +%Y%m%d-%H%M%S).conf"
    if [ "$DRY" = 0 ]; then
        cp -a "$NGINX_SITE" "$backup"
        BLOCK="$(render_block)" MARK_BEGIN="$MARK_BEGIN" MARK_END="$MARK_END" \
            python3 - "$NGINX_SITE" <<'PY'
import os, re, sys
path = sys.argv[1]
begin, end = os.environ['MARK_BEGIN'], os.environ['MARK_END']
block = os.environ['BLOCK'].rstrip() + '\n'
text = open(path, encoding='utf-8').read()
text = re.sub(re.escape(begin) + r'.*?' + re.escape(end) + r'\n?', '', text, flags=re.S)
m = re.search(r'^[ \t]*listen[^;]*ssl[^;]*;[ \t]*$', text, flags=re.M)
if not m:
    sys.exit('没有找到 listen ... ssl 行，无法定位插入点')
text = text[:m.end()] + '\n' + begin + '\n' + block + end + text[m.end():]
open(path, 'w', encoding='utf-8').write(text)
PY
        if ! nginx -t >/dev/null 2>&1; then
            cp -a "$backup" "$NGINX_SITE"
            die "nginx 配置校验失败，已还原。手动看：nginx -t"
        fi
        systemctl reload nginx
    else
        printf '    [dry] 会备份到 %s 并插入片段\n' "$backup"
    fi
    ok "nginx 已重载（备份：$backup）"
}

smoke() {
    log "冒烟检查"
    local fail=0
    if systemctl is-active --quiet tavern-maintenance.service; then
        if curl -sf --max-time 5 http://127.0.0.1:8931/status >/dev/null; then
            ok "维护 API :8931 通"
        else
            warn "服务在跑但 :8931 没响应"; fail=1
        fi
    else
        warn "tavern-maintenance 没在跑"; fail=1
    fi
    if systemctl is-active --quiet tavern-blur.service; then
        ok "预模糊 :8932 服务在跑"
    else
        warn "tavern-blur 没在跑"; fail=1
    fi
    if [ -e "$ST/plugins/tavern-tools/index.mjs" ]; then
        ok "酒馆插件已挂载"
    else
        warn "酒馆插件软链不对"; fail=1
    fi
    if [ -f "$ROOT/services/plugins/tavern-tools/avatar/index.mjs" ]; then
        ok "头像优化模块已内置在主插件"
    else
        warn "主插件缺少内置头像优化模块"; fail=1
    fi
    if [ -e "$ST/plugins/tavern-avatar" ]; then
        warn "发现旧独立 tavern-avatar 插件残留，重启前请重跑安装器完成迁移"; fail=1
    fi
    if [ -f "$ROOT/boot/register.mjs" ]; then
        ok "运行时补丁引擎已就位（$ROOT/boot）"
    else
        warn "缺 $ROOT/boot/register.mjs，启动加速/捕获补丁不会生效"; fail=1
    fi
    return "$fail"
}

do_install() {
    need_root
    detect_st
    check_deps
    ensure_token
    install_files
    install_plugin
    tune_config
    render_systemd
    apply_nginx
    smoke || warn "冒烟有失败项，按上面的提示排查"
    cat <<EOF

安装完成（stmd-server $VERSION）
  安装目录   $ROOT
  酒馆目录   $ST
  blur 前缀  /tt-blur-$BLUR_TOKEN/

下一步：
  1) 重启酒馆让插件生效
  2) 如果想让「启动加速 / 后台生成捕获」这些补丁生效，把酒馆的启动命令改成：

       node --import file://$ROOT/boot/register.mjs server.js

     并带上环境变量（用 systemd 就在 [Service] 里加 Environment=）：

       TT_PATCH_DIR=$ROOT/patches
       TT_PATCH_STATE=$ROOT/state/patches.json
       TT_ST=$ST

     不加这几行也不会坏：插件照常工作，只是补丁不生效（磁盘上永远是酒馆原版）。
     不想留补丁时删掉 --import 就行，一条命令回滚。
  3) 酒馆设置 → 扩展 → 小美化集 → 「测试中」，三条应显示「可用」
  4) 不想用了：bash install.sh --uninstall

EOF
}

# ── 检查 / 卸载 ─────────────────────────────────────────────

do_check() {
    detect_st
    check_deps
    check_materialized
    ensure_token >/dev/null
    log "当前状态"
    for u in tavern-blur.service tavern-maintenance.service tt-bg-shrink.path tt-bg-shrink.timer; do
        if systemctl is-active --quiet "$u"; then ok "$u 运行中"; else warn "$u 未运行"; fi
    done
    smoke || true
    log "接口自测"
    curl -s --max-time 5 http://127.0.0.1:8931/status || warn "维护 API 不通"
    echo
}

do_uninstall() {
    need_root
    detect_st
    # 先还原物化过的酒馆源码，再删安装目录（还原要读 ROOT 里的 journal 和备份）。
    # 还原失败就中止卸载，不把改了一半的源码留在酒馆里。
    if [ -f "$(patch_tool)" ]; then
        if ! run_patches off --allow-external; then
            die "源码还原失败，已停止卸载（插件与数据未删）；按上面的提示处理后再试"
        fi
    else
        warn "找不到物化工具，跳过源码还原（这可能是一份很旧的后端）"
    fi
    log "停用并移除服务"
    run systemctl disable --now tavern-blur.service tavern-maintenance.service tt-bg-shrink.path tt-bg-shrink.timer || true
    if [ "$DRY" = 0 ]; then
        rm -f /etc/systemd/system/tavern-blur.service \
              /etc/systemd/system/tavern-maintenance.service \
              /etc/systemd/system/tt-bg-shrink.service \
              /etc/systemd/system/tt-bg-shrink.path \
              /etc/systemd/system/tt-bg-shrink.timer
    fi
    run systemctl daemon-reload
    log "摘掉酒馆插件"
    if [ "$DRY" = 0 ]; then
        local MERGED_AVATAR_CLI="$ROOT/services/plugins/tavern-tools/avatar/cli.mjs"
        if [ -f "$MERGED_AVATAR_CLI" ]; then
            node "$MERGED_AVATAR_CLI" uninstall --st "$ST" --user "$USER_DIR" --root "$ROOT" || warn "内置头像模块清理不完整，检查 $ST/public/index.html"
        elif [ -f "$ST/plugins/tavern-avatar/cli.mjs" ]; then
            # 从 ≤0.8.69 直接运行最新卸载器、ROOT 尚未更新时的兼容路径。
            ( cd "$ST" && node "$ST/plugins/tavern-avatar/cli.mjs" uninstall ) || warn "旧 tavern-avatar 清理不完整，检查 $ST/public/index.html"
        fi
    fi
    run rm -rf "$ST/plugins/tavern-avatar"
    run rm -rf "$ST/plugins/tavern-tools"
    log "移除 nginx 片段"
    if [ -f "$NGINX_SITE" ] && [ "$DRY" = 0 ]; then
        BLOCK="x" MARK_BEGIN="$MARK_BEGIN" MARK_END="$MARK_END" python3 - "$NGINX_SITE" <<'PY'
import os, re, sys
path = sys.argv[1]
begin, end = os.environ['MARK_BEGIN'], os.environ['MARK_END']
text = open(path, encoding='utf-8').read()
new = re.sub(re.escape(begin) + r'.*?' + re.escape(end) + r'\n?', '', text, flags=re.S)
if new != text:
    open(path, 'w', encoding='utf-8').write(new)
    print('nginx 片段已移除')
PY
        nginx -t >/dev/null 2>&1 && systemctl reload nginx || warn "nginx 校验失败，检查 $NGINX_SITE"
    fi
    # 卸载不动酒馆自己的文件，但有两处「我们留下的痕迹」要说清楚，
    # 否则以后升级酒馆会被本地改动拦住、或者不知道备份配置去哪了。
    if grep -q 'picker suspends the page on iOS' "$ST/public/script.js" 2>/dev/null \
       || grep -q 'pointerdown.bg-mobile-menu' "$ST/public/scripts/backgrounds.js" 2>/dev/null; then
        warn "iOS 补丁仍留在酒馆的 public/ 里：升级酒馆前先到面板「iOS 专属修复」点还原，"
        warn "否则 git pull 可能因本地改动被拒（或升级后补丁被覆盖、需重新应用）。"
    fi
    local cfg_backup
    cfg_backup=$(ls -1t "$ROOT"/backup/config.yaml.* 2>/dev/null | head -1 || true)
    if [ -n "$cfg_backup" ]; then
        warn "酒馆 config.yaml 里的 numberOfBackups 仍是安装时改的值；要还原：cp \"$cfg_backup\" $ST/config.yaml"
    fi

    if [ "$PURGE" = 1 ]; then
        log "删除安装目录 $ROOT"
        run rm -rf "$ROOT"
    else
        warn "数据保留在 $ROOT（要一起删：--purge）"
    fi
    ok "卸载完成，重启酒馆生效"
}

# ── 升级酒馆（--upgrade-tavern）──────────────────────────────
# 为什么需要一整段：这台机器上的酒馆不是「在某条分支上」的克隆，而是
#   detached HEAD @ 某个 tag + 只抓那一个 tag 的 fetch refspec（安装脚本当初就是按 tag 下载的），
# 所以 `git pull` 根本没有上游可用。升级必须显式：先还原物化 → 要人确认 → 按目标抓取/检出 → 重新物化。
#
# 目标（默认「最新正式 tag」）：
#   --tag 1.19.2      指定版本 tag（检出后仍是 detached HEAD，和现在形态一致）
#   --branch release  跟随官方分支（release 稳定线 / staging 开发线），会挂到本地同名分支
tavern_state() {
    local branch tag commit
    branch=$( cd "$ST" && git rev-parse --abbrev-ref HEAD 2>/dev/null || echo '?' )
    tag=$( cd "$ST" && git describe --tags --exact-match 2>/dev/null || echo '' )
    commit=$( cd "$ST" && git rev-parse --short HEAD 2>/dev/null || echo '?' )
    local version; version=$( node -e 'try{process.stdout.write(require(process.argv[1]).version)}catch{}' "$ST/package.json" 2>/dev/null || echo '?' )
    printf '%s|%s|%s|%s' "$branch" "$tag" "$commit" "$version"
}

tavern_latest_tag() {
    ( cd "$ST" && timeout 60 git ls-remote --tags origin 2>/dev/null || true ) \
        | sed -n 's#.*refs/tags/##p' \
        | grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' \
        | sort -V | tail -1 || true
}

# 升级进度：前端轮询 /update/tavern/progress 显示「到哪一步了」。写不出来不影响升级。
tavern_progress() {
    local step="$1" f
    f="$ROOT/state/tavern-upgrade-progress.json"
    mkdir -p "$ROOT/state" 2>/dev/null || true
    printf '{"step":"%s","at":%s}\n' "$step" "$(date +%s)" > "$f.tmp" 2>/dev/null && mv "$f.tmp" "$f" 2>/dev/null || true
}

do_upgrade_tavern() {
    need_root
    if [ "$DRY" = 1 ]; then
        warn "升级酒馆不支持 --dry-run（会真的 fetch / checkout / npm install / 重启）；已退出，什么都没动"
        exit 0
    fi
    detect_st
    tavern_progress resolve
    log "升级酒馆（$ST）"
    local tool; tool=$(patch_tool)
    local state branch tag commit version
    state=$(tavern_state)
    branch=${state%%|*}; state=${state#*|}
    tag=${state%%|*}; state=${state#*|}
    commit=${state%%|*}; version=${state##*|}
    ok "当前：版本 $version · 分支 $branch${tag:+ · tag $tag} · 提交 $commit"

    # 1) 先还原物化。判据不能只数 patched：unmanaged / modified 同样会让 checkout 撞上本地改动，
    #    而且「找不到备份」恰恰只有 `off` 会报错拦住升级——数成 0 就等于把这一层保护跳过去了。
    local out patched unmanaged modified dirty
    out=""
    if [ -f "$tool" ]; then
        out=$(node "$tool" --patches status --json --root "$ROOT" --st "$ST" 2>/dev/null || true)
    fi
    patched=$(count_state "$out" patched)
    unmanaged=$(count_state "$out" unmanaged)
    modified=$(count_state "$out" modified)
    dirty=$((patched + unmanaged + modified))
    if [ "$dirty" -gt 0 ]; then
        log "有 $dirty 个文件不是原版（已物化 $patched · 找不到备份 $unmanaged · 被外部改过 $modified），先还原"
    else
        ok "没有物化残留，源码是原版"
    fi
    # 即使 status 把“已经是新版原版”的旧记录看成原版（dirty=0），也要跑一次对账销掉过期 journal。
    # 只允许跳过“内容等于当前 git HEAD 官方基线”的记录；真正的外部改动仍中止升级。
    # 未收录官方归档的新版由只读 git show HEAD:<target> 取证，不再因归档没跟上而永久挡住升级。
    if [ -f "$tool" ]; then
        run_patches off --allow-external --only-upstream-original \
            || die "还原失败，先别升级（看上面输出；找不到备份/文件不明的改动先手工处理）"
    fi

    # 2) 确定目标
    local target_kind target_ref
    if [ -n "$TAVERN_TARGET" ]; then
        target_kind=${TAVERN_TARGET%%:*}
        target_ref=${TAVERN_TARGET#*:}
    else
        target_kind=tag
        target_ref=$(tavern_latest_tag)
        [ -n "$target_ref" ] || die "查不到官方最新 tag（网络不通？），可以显式指定 --tag 或 --branch"
    fi
    case "$target_kind" in
        tag)    log "目标：tag $target_ref（detached HEAD，和当前形态一致）" ;;
        branch) log "目标：分支 $target_ref（会挂到本地同名分支）" ;;
        *)      die "未知目标：$target_kind（用 --tag / --branch）" ;;
    esac

    # 3) 确认
    if [ "$ASSUME_YES" != 1 ]; then
        printf '\n'
        warn "接下来会：检出 $target_kind $target_ref → 必要时 npm install → 重新物化 → 重启酒馆。"
        warn "升级后这些优化保持关闭，等适配完再在面板上打开总开关。"
        printf '确认继续请输入 true（其他任意内容取消）：'
        local answer=""
        read -r answer || answer=""
        if [ "$answer" != "true" ]; then
            warn "已取消。源码现在就是原版，没有任何半截状态；重新开启：bash install.sh --patches materialized"
            exit 1
        fi
    fi

    # 4) 抓取 + 检出（浅克隆：只抓需要的那一个 ref）
    tavern_progress fetch
    log "抓取 $target_kind $target_ref"
    if [ "$target_kind" = tag ]; then
        ( cd "$ST" && git fetch --depth 1 origin "+refs/tags/$target_ref:refs/tags/$target_ref" ) \
            || die "抓取 tag 失败（网络？）；源码仍是原版，可以重跑"
        tavern_progress checkout
        ( cd "$ST" && git checkout --detach "refs/tags/$target_ref" ) \
            || die "检出版本失败：多半是本地有改动会和目标版本冲突——先 git stash 或备份改动再试；源码仍是原版"
    else
        ( cd "$ST" && git fetch --depth 1 origin "+refs/heads/$target_ref:refs/remotes/origin/$target_ref" ) \
            || die "抓取分支失败（网络？）；源码仍是原版，可以重跑"
        tavern_progress checkout
        ( cd "$ST" && git checkout -B "$target_ref" "refs/remotes/origin/$target_ref" ) \
            || die "检出分支失败：多半是本地有改动会和目标版本冲突——先 git stash 或备份改动再试；源码仍是原版"
    fi
    local new_version
    new_version=$( node -e 'try{process.stdout.write(require(process.argv[1]).version)}catch{}' "$ST/package.json" 2>/dev/null || true )
    ok "酒馆版本：$new_version"

    # 5) 依赖变了才装
    local dep_changed
    tavern_progress deps
    dep_changed=$( cd "$ST" && git diff --name-only 'HEAD@{1}' HEAD -- package.json package-lock.json 2>/dev/null || true )
    if [ -n "$dep_changed" ]; then
        log "依赖有变动，安装依赖（npm install）"
        ( cd "$ST" && npm install --omit=dev ) || warn "npm install 失败，先别启动，检查网络后手工重跑"
    fi

    # 6) 新版本还在审计区间就自动重新物化
    #    这里必须用 --strict：非 strict 时「所有补丁都被版本闸门挡住」也会返回 ok:true，
    #    拿 ok 当判据等于恒真，会一直打印「仍在已审计区间」。
    tavern_progress rematerialize
    if [ -f "$tool" ]; then
        local dry
        dry=$(node "$tool" --patches materialized --dry-run --strict --root "$ROOT" --st "$ST" 2>/dev/null || true)
        if printf '%s' "$dry" | grep -q '"ok": true'; then
            log "新版本仍在已审计区间，自动重新物化"
            run_patches materialized || warn "物化没成功，先保持原版"
        else
            warn "新版本不在已审计区间（还没适配）：这些优化保持关闭，适配完在面板打开总开关"
        fi
    fi

    # 7) 重启
    tavern_progress restart
    if [ "$NO_RESTART" = 1 ]; then
        warn "按 --no-restart 跳过重启"
    elif [ -f /etc/supervisor/supervisord.conf ]; then
        log "重启酒馆"
        supervisorctl -c /etc/supervisor/supervisord.conf restart st:st_00 || warn "自动重启失败，请手工重启酒馆"
    else
        warn "没找到 supervisor，请手工重启酒馆"
    fi
    ok "升级流程走完；页面刷新一下"
    tavern_progress done
}

do_update() {
    log "更新代码"
    if [ -d "$REPO_DIR/.git" ]; then
        ( cd "$REPO_DIR" && git pull --ff-only ) || die "git pull 失败（本地有改动？先 commit 或 stash）"
    fi
    # 兜底：调用方没传 --st / --user 时自己探测，否则下面 exec 会带着空参数报错
    [ -n "${ST:-}" ] || detect_st
    [ -n "${USER_DIR:-}" ] || USER_DIR="default-user"
    # 把 --no-nginx / --no-config 一起传下去：面板上的「后端更新」只更新程序与服务，
    # 不该顺手重写 nginx 站点或酒馆 config。
    local passthrough=()
    [ "$NO_NGINX" = 1 ] && passthrough+=(--no-nginx)
    [ "$NO_CONFIG" = 1 ] && passthrough+=(--no-config)
    exec bash "$REPO_DIR/install.sh" --st "$ST" --user "$USER_DIR" "${passthrough[@]}"
}

case "$MODE" in
    install)   do_install ;;
    check)     do_check ;;
    uninstall) do_uninstall ;;
    update)    do_update ;;
    patches)
        need_root;
        detect_st;
        if [ -n "$REPLACE_EXTERNAL" ]; then
            run_patches "$PATCHES_MODE" --replace-external "$REPLACE_EXTERNAL"
        else
            run_patches "$PATCHES_MODE"
        fi
        ;;
    upgrade-tavern) do_upgrade_tavern ;;
esac
