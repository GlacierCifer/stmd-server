/**
 * 控制面：`GET /status` —— 一次探测拿到这台服务器上有什么。
 *
 * 为什么单独一层：它要看的东西最多（脚本、python 服务、目录体积、补丁目录、能力开关），
 * 和「注册路由」本身没关系。搬出来之后 index.mjs 只剩编排，改某个能力的统计方式
 * 不用在 init() 里翻两百行。
 *
 * 缓存：60 秒内重复调用直接回上一份结果（面板一次要打好几个探测，弱网下重算容易撞超时）。
 * 缓存跟着本模块走：register() 调用一次就有一份。
 *
 * ctx 里全是「只读事实」：路径、开关、以及三个探测函数（runScript / probeLocal / dirMB）。
 * 不往这里塞业务状态，避免拆出来的模块反过来又变成第二个 index.mjs。
 */
import fs from 'node:fs';
import path from 'node:path';

const STATUS_TTL_MS = 60_000;

/** 只算目录里的直属文件（不算子目录）：列表用的是 avatar-display/ 下的小图，big/ 是详情页大图。 */
function flatFiles(dir) {
    try {
        // .index.json 是插件自己的同步索引，不是派生头像；不排除它会把 1 张卡报成 2 张派生图
        return fs.readdirSync(dir, { withFileTypes: true }).filter((item) => item.isFile() && !item.name.startsWith('.'));
    } catch {
        return [];
    }
}

/** 目录里直属文件的总大小（MB，一位小数）；不存在返回 0。 */
function flatMB(dir) {
    return Math.round((flatFiles(dir).reduce((sum, item) => {
        try { return sum + fs.statSync(path.join(dir, item.name)).size; } catch { return sum; }
    }, 0) / 1048576) * 10) / 10;
}

/** 目录里的文件数（可按后缀过滤）；读不到返回 0。 */
function countFiles(dir, ext) {
    try {
        return fs.readdirSync(dir).filter((name) => !ext || name.toLowerCase().endsWith(ext)).length;
    } catch {
        return 0;
    }
}

export function register(router, ctx) {
    const {
        version: VERSION, pluginId, stRoot: ST_ROOT, userDir: USER_DIR, root: ROOT, here: HERE,
        backupDir: BACKUP_DIR, keep: KEEP_BACKUPS, canManageServices: CAN_MANAGE_SERVICES,
        canSelfUpdate: CAN_SELF_UPDATE = CAN_MANAGE_SERVICES,
        shrink: SHRINK, runScript, probeLocal, dirMB, settingsFingerprint,
        docker: IS_DOCKER = false, pythonReady = true,
    } = ctx;

    let cache = { at: 0, body: null };

    router.get('/status', async (_req, res) => {
        // 60 秒内重复调用直接回缓存：面板一次要打好几个探测，弱网下重算容易撞上 3 s 超时。
        if (cache.body && Date.now() - cache.at < STATUS_TTL_MS) {
            return res.json({ ...cache.body, cachedAgeMs: Date.now() - cache.at });
        }
        const capabilities = {};
        const hasPython = typeof pythonReady === 'function' ? pythonReady() : pythonReady;

        // 背景压缩：脚本在不在、**并且真能跑**（只看文件会把「Windows 上缺 fcntl」
        // 这种事报成「可用」，用户在面板上点了才发现跑不起来）。
        const shrinkProbe = fs.existsSync(SHRINK) ? await runScript(['--json']) : { code: -1, output: 'no script' };
        capabilities.bgShrink = {
            available: shrinkProbe.code === 0,
            reason: shrinkProbe.code === 0 ? undefined : shrinkProbe.output.trim().split('\n').slice(-1)[0],
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/bg-shrink',
            label: '背景图自动压缩',
        };

        // 角色卡去重：旁边的维护 API（python，默认 8931）
        const maintenance = await probeLocal(process.env.TT_MAINTENANCE_URL || 'http://127.0.0.1:8931/status', 800);
        capabilities.dedupe = {
            available: maintenance.available,
            reason: maintenance.available ? undefined : maintenance.reason,
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/maintenance',
            directEndpoint: '/tt-maintenance',
            label: '角色卡去重',
            stats: maintenance.body || undefined,
        };

        // 头像优化：0.8.70 起并入本插件内部模块，不再依赖另一个 tavern-avatar 插件目录。
        // 这里报内部模块是否在 + 体积效果；实际同步状态由 /avatar/check 给出。
        const avatarModule = path.join(HERE, 'avatar', 'index.mjs');
        const avatarOut = path.join(ST_ROOT, 'data', USER_DIR, 'avatar-display');
        const charsDir = path.join(ST_ROOT, 'data', USER_DIR, 'characters');
        const avatarModuleExists = fs.existsSync(avatarModule);
        const avatarAvailable = avatarModuleExists && hasPython !== false;
        capabilities.avatar = {
            available: avatarAvailable,
            reason: avatarAvailable ? undefined
                : (!avatarModuleExists
                    ? '缺少主插件内置的头像模块；重新运行一键安装脚本通常会补装'
                    : (IS_DOCKER
                        ? '官方 Docker 镜像默认没有 Python/Pillow，头像缩图不可用；可自建带 Python/Pillow 的镜像'
                        : '缺少 Python/Pillow，头像缩图不可用')),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/avatar',
            label: '角色卡头像优化',
            linked: fs.existsSync(path.join(ST_ROOT, 'public', 'avatar-display')),
            displayMB: flatMB(avatarOut),
            bigMB: dirMB(path.join(avatarOut, 'big')),
            cardsMB: dirMB(charsDir),
            cardCount: countFiles(charsDir, '.png'),
            displayCount: flatFiles(avatarOut).length,
            bigCount: countFiles(path.join(avatarOut, 'big')),
        };

        // 人设（用户）头像：前端做懒加载 + 缩图，这里只统计张数与体积（只 stat 目录，不读图片内容）
        // 目录名必须与酒馆一致：ST 1.19.1 的 directories.avatars = 'User Avatars'
        // （见 src/constants.js）。写成 'avatars' 会恒报 0 张，前端「真实统计」永远不出现。
        const personaDir = path.join(ST_ROOT, 'data', USER_DIR, 'User Avatars');
        const personaFiles = flatFiles(personaDir).filter((item) => /\.(png|jpe?g|webp|gif)$/i.test(item.name));
        const personaBytes = personaFiles.reduce((sum, item) => {
            try { return sum + fs.statSync(path.join(personaDir, item.name)).size; } catch { return sum; }
        }, 0);
        capabilities.personaAvatar = {
            available: fs.existsSync(personaDir),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/status',
            label: '人设头像优化',
            count: personaFiles.length,
            bytes: personaBytes,
            mb: Math.round((personaBytes / 1048576) * 10) / 10,
        };

        // 聊天备份清理：有备份目录就能用
        capabilities.backupPrune = {
            available: fs.existsSync(BACKUP_DIR),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/backups',
            label: '聊天备份清理',
            keep: KEEP_BACKUPS,
        };

        // 扩展体积清理：有扩展目录就能用
        capabilities.extClean = {
            available: fs.existsSync(path.join(ST_ROOT, 'data', USER_DIR, 'extensions')),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/extensions',
            label: '扩展体积清理',
        };

        // 后端自更新 / 酒馆本体升级 / 封存重启：都依赖 install.sh + 服务管理器。
        // 手动模式（Windows / Termux / 无 systemd）里这三件事要用户自己做，明确标为不可用。
        const manualReason = IS_DOCKER
            ? 'Docker 部署：后端更新请在宿主机重跑一键安装脚本；重启酒馆请执行 docker restart <容器名>（容器内没有 systemd）'
            : '手动安装模式：请 git pull 后重新运行安装器；重启酒馆请手动操作';
        capabilities.selfUpdate = {
            available: CAN_SELF_UPDATE,
            reason: CAN_SELF_UPDATE ? undefined : manualReason,
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/update/check',
            label: '后端更新',
        };
        const tavernGitCheckout = fs.existsSync(path.join(ST_ROOT, '.git'));
        const tavernUpdateAvailable = !IS_DOCKER && tavernGitCheckout
            && (CAN_MANAGE_SERVICES || CAN_SELF_UPDATE);
        capabilities.tavernUpdate = {
            // 两种自动路线（systemd/supervisor 与 Termux）都要求酒馆目录是 git checkout（升级脚本会 git fetch/checkout）。
            // 不是 git 安装（zip 解压）时一律不可用，先把这张牌亮成可用只会点了才报错（而且会先还原物化补丁）。
            available: tavernUpdateAvailable,
            reason: tavernUpdateAvailable
                ? undefined
                : (IS_DOCKER
                    ? 'Docker 部署：酒馆本体升级请更新镜像（docker compose pull && docker compose up -d）；不要用面板升级'
                    : (!tavernGitCheckout
                        ? '酒馆目录不是 git checkout（没有 .git）：酒馆本体升级只支持从官方 git 仓库拉取或按 tag 拉取的酒馆；zip 解压 / 手动拷贝的请按官方方式升级'
                        : (CAN_SELF_UPDATE ? 'Termux 手动模式：酒馆需要是 git checkout 才能升级（当前不是 git 仓库）' : manualReason))),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/update/tavern',
            label: '酒馆本体升级',
        };
        capabilities.control = {
            available: CAN_MANAGE_SERVICES,
            reason: CAN_MANAGE_SERVICES ? undefined : manualReason,
            restart: CAN_MANAGE_SERVICES,
            selfUpdate: CAN_MANAGE_SERVICES,
            tavernUpgrade: CAN_MANAGE_SERVICES,
            version: VERSION,
            label: '服务控制',
        };

        // iOS 专属修复：补丁目录存在就能用
        capabilities.iosPatches = {
            available: fs.existsSync(path.join(ROOT, 'patches', 'ios')),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/patches',
            label: 'iOS 专属修复',
        };

        // 启动加速（可选补丁）：目录存在就能用；默认一个都不应用
        capabilities.perfPatches = {
            available: fs.existsSync(path.join(ROOT, 'patches', 'perf')),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/patches?group=perf',
            label: '启动加速',
        };

        // 酒馆 Logo 自定义（三个文本补丁 + 上传图）
        capabilities.logoPatches = {
            available: fs.existsSync(path.join(ROOT, 'patches', 'logo')),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/patches?group=logo',
            label: '酒馆 Logo 替换',
        };

        // 预设按需取：配合「启动瘦身」补丁，单读一个 OpenAI 预设文件
        capabilities.presetOnDemand = {
            available: fs.existsSync(path.join(ST_ROOT, 'data', USER_DIR, 'OpenAI Settings')),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/preset',
            label: '预设按需加载',
        };

        // 主题按需取：配合「启动瘦身」补丁，单读一个主题文件
        capabilities.themeOnDemand = {
            available: fs.existsSync(path.join(ST_ROOT, 'data', USER_DIR, 'themes')),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/theme',
            label: '主题按需加载',
        };

        // 设置跨会话复用：后端只负责「内容指纹」和下发 Service Worker 脚本，
        // 缓存与命中判定都在浏览器里（见 sw.js）。
        capabilities.settingsCache = {
            available: Boolean(settingsFingerprint) && fs.existsSync(path.join(HERE, 'sw.js')),
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/settings/hash',
            sw: '/api/plugins/tavern-tools/sw.js',
            label: '设置跨会话复用',
        };

        // 生成代理（后台生成恢复）：插件路由在就能用。前端扩展靠这条能力决定「要不要挂 fetch 包装」。
        capabilities.generation = {
            available: true,
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/gen-proxy',
            label: '后台生成恢复',
        };

        // 卡顿上报：插件路由在就能用。
        capabilities.telemetry = {
            available: true,
            version: VERSION,
            endpoint: '/api/plugins/tavern-tools/telemetry',
            label: '卡顿上报',
        };

        const body = { ok: true, name: pluginId, version: VERSION, docker: IS_DOCKER, capabilities };
        cache = { at: Date.now(), body };
        res.json(body);
    });
}
