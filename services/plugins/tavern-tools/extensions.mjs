/**
 * 扩展体积清理。
 *
 * 背景：第三方扩展是 git clone 进来的，`.git` 里攒着完整历史（有的一百多 MB），
 * 目录里还有 `node_modules`、`*.bak`、日志这些没人清的东西。酒馆自己不管这些，
 * 用户也没意识。
 *
 * 这个模块只做三件事：列出来、算清楚、按用户勾选清掉。安全约束：
 *   1. 路径必须落在两个扩展根目录下，名字做白名单校验，杜绝 `..`；
 *   2. 永不删除扩展目录本身，也不碰源码文件；
 *   3. 所有清理都能 dry-run，默认 dry-run；
 *   4. 动 git 历史（变浅）单独列为「危险」动作，必须用户显式勾选。
 */
import fs from 'node:fs';
import path from 'node:path';
import * as safeFs from './safeFs.mjs';
import { spawn } from 'node:child_process';

const JUNK_FILE_RE = /(\.bak([-.].*)?$)|(\.orig$)|(\.rej$)|(\.log$)|(^\.DS_Store$)|(^Thumbs\.db$)/i;
const JUNK_DIRS = new Set(['node_modules', '__pycache__', 'node_modules_old', '.venv', 'venv']);
const NAME_RE = /^[A-Za-z0-9_.\- \u4e00-\u9fa5]+$/;
const MAX_ENTRIES = 300_000;

function run(cmd, args, cwd, timeoutMs = 120_000) {
    return new Promise((resolve) => {
        let out = '';
        let err = '';
        const child = spawn(cmd, args, { cwd });
        const timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }, timeoutMs);
        child.stdout.on('data', (chunk) => { out += chunk; });
        child.stderr.on('data', (chunk) => { err += chunk; });
        child.on('error', (error) => { clearTimeout(timer); resolve({ code: -1, out, err: String(error.message) }); });
        child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
    });
}

/** 两个扩展根：全局（public/scripts/extensions）与用户（data/<user>/extensions）。 */
export function extensionRoots(ST_ROOT, userDir) {
    return [
        { label: '全局', dir: path.join(ST_ROOT, 'public', 'scripts', 'extensions') },
        { label: '用户', dir: path.join(ST_ROOT, 'data', userDir, 'extensions') },
    ];
}

/** 列出扩展目录。
 *  - 用户目录：全部列出（用户自己装的，包括手工拷贝的）；
 *  - 全局目录：**只列 git 仓库**——public/scripts/extensions 下的 assets / gallery / expressions
 *    这些是酒馆内置扩展，不是要清理的对象，列出来只会诱导误操作。
 */
export function listExtensions(ST_ROOT, userDir) {
    const out = [];
    for (const root of extensionRoots(ST_ROOT, userDir)) {
        const isGlobal = root.label === '全局';
        let names = [];
        try {
            names = fs.readdirSync(root.dir);
        } catch { continue; }
        for (const name of names) {
            if (name.startsWith('.')) continue;
            const full = path.join(root.dir, name);
            let stat;
            try { stat = fs.statSync(full); } catch { continue; }
            if (!stat.isDirectory()) continue;
            const isRepo = fs.existsSync(path.join(full, '.git'));
            if (isGlobal && !isRepo) continue;
            out.push({ name, scope: root.label, path: full, isRepo });
        }
    }
    return out;
}

/** 严格解析：名字白名单 + 解析后的真实路径必须仍在扩展根下。 */
export function resolveExtension(ST_ROOT, userDir, name) {
    if (typeof name !== 'string' || !NAME_RE.test(name) || name === '.' || name === '..') return null;
    for (const root of extensionRoots(ST_ROOT, userDir)) {
        const candidate = path.join(root.dir, name);
        let real;
        try { real = fs.realpathSync(candidate); } catch { continue; }
        let rootReal;
        try { rootReal = fs.realpathSync(root.dir); } catch { continue; }
        if (!real.startsWith(rootReal + path.sep)) continue;
        try {
            if (!fs.statSync(real).isDirectory()) continue;
        } catch { continue; }
        return { name, scope: root.label, path: real, isRepo: fs.existsSync(path.join(real, '.git')) };
    }
    return null;
}

/** 走一遍目录，按类别累计体积。不跟随软链，避免环。 */
export function breakdown(dir) {
    const result = { total: 0, git: 0, nodeModules: 0, junk: 0, source: 0, files: 0, junkFiles: [] };
    let entries = 0;
    const walk = (current, kind) => {
        let items;
        try { items = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
        for (const item of items) {
            if (++entries > MAX_ENTRIES) return;
            const full = path.join(current, item.name);
            if (item.isSymbolicLink()) continue;
            if (item.isDirectory()) {
                if (item.name === '.git') { walk(full, 'git'); continue; }
                if (JUNK_DIRS.has(item.name)) { walk(full, 'nodeModules'); continue; }
                walk(full, kind);
                continue;
            }
            if (!item.isFile()) continue;
            let size = 0;
            try { size = fs.statSync(full).size; } catch { continue; }
            result.total += size;
            result.files += 1;
            const bucket = kind === 'git' ? 'git'
                : kind === 'nodeModules' ? 'nodeModules'
                : (JUNK_FILE_RE.test(item.name) ? 'junk' : 'source');
            result[bucket] += size;
            if (bucket === 'junk' && result.junkFiles.length < 50) {
                result.junkFiles.push(path.relative(dir, full));
            }
        }
    };
    walk(dir, 'source');
    return result;
}

/** git 对象统计：能看出「历史占了多大」。 */
export async function gitInfo(dir) {
    const counts = await run('git', ['count-objects', '-v'], dir, 20_000);
    if (counts.code !== 0) return null;
    const info = {};
    for (const line of counts.out.split('\n')) {
        const [key, value] = line.trim().split(':');
        if (key && value !== undefined) info[key.trim()] = Number(value.trim()) || value.trim();
    }
    const branch = await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], dir, 10_000);
    return {
        branch: branch.code === 0 ? branch.out.trim() : null,
        // 已经是浅克隆（depth=1）的仓库没有历史可裁：读 .git/shallow 比再起一个 git 进程便宜
        shallow: fs.existsSync(path.join(dir, '.git', 'shallow')),
        sizeKB: info['size'] ?? null,
        inPackKB: info['size-pack'] ?? null,
        count: info['count'] ?? null,
        inPack: info['in-pack'] ?? null,
        packed: info['packs'] ?? null,
    };
}

/** 清理扩展历史时要拼进 git fetch 的分支名：只允许安全 ref，挡掉 --upload-pack= 这类选项注入。 */
export function isSafeGitBranch(branch) {
    if (typeof branch !== 'string' || !branch || branch.length > 250) return false;
    if (branch === 'HEAD' || branch === '@' || branch.startsWith('-') || branch.startsWith('/') || branch.endsWith('/')) return false;
    if (branch.endsWith('.') || branch.endsWith('.lock')) return false;
    if (branch.includes('..') || branch.includes('@{') || branch.includes('//')) return false;
    return !/[\s\x00-\x1f\x7f~^:?*[\\]/.test(branch);
}

/** 探测：分类体积 + git 统计 + 每个动作预计能省多少。 */
export async function scan(ST_ROOT, userDir, name) {
    const target = resolveExtension(ST_ROOT, userDir, name);
    if (!target) return { ok: false, reason: 'not-found' };
    const parts = breakdown(target.path);
    const git = target.isRepo ? await gitInfo(target.path) : null;
    const mb = (bytes) => Number((bytes / 1024 / 1024).toFixed(2));
    return {
        ok: true,
        name: target.name,
        scope: target.scope,
        isRepo: target.isRepo,
        branch: git?.branch || null,
        totalMB: mb(parts.total),
        files: parts.files,
        parts: {
            sourceMB: mb(parts.source),
            gitMB: mb(parts.git),
            nodeModulesMB: mb(parts.nodeModules),
            junkMB: mb(parts.junk),
        },
        junkExamples: parts.junkFiles,
        git,
        // 预估都尽量用「可核实的事实」，不再拍脑袋按比例乘：
        //   gc：松散对象（count-objects 的 size，按磁盘块算）会被压进 pack。但它不能超过
        //       「.git 里 pack 以外的那部分」——否则会出现「安全可省 40.66 MB」比
        //       整个 git 目录（39.57 MB）还大的鬼话，所以这里夹一下上限。
        //   shallow：已经是浅克隆的仓库没有历史可裁（以前会在这里报几十 MB，纯属骗人）。
        estimate: (() => {
            const gitMB = mb(parts.git);
            const packMB = Number(git?.inPackKB ?? 0) / 1024;
            const looseMB = Number.isFinite(Number(git?.sizeKB)) && git?.sizeKB !== null
                ? Number(git.sizeKB) / 1024
                : 0;
            const gcMB = target.isRepo
                ? Number(Math.max(0, Math.min(looseMB, gitMB - packMB)).toFixed(2))
                : 0;
            const junkMB = mb(parts.junk);
            return {
                gcMB,
                shallowMB: target.isRepo && !git?.shallow ? mb(Math.max(0, parts.git - parts.source * 1.2)) : 0,
                nodeModulesMB: mb(parts.nodeModules),
                junkMB,
                // 「安全可省」= 不动 git 历史就能拿回的空间，前端按它排序
                safeMB: Number((gcMB + junkMB).toFixed(2)),
            };
        })(),
    };
}

/** 清理。actions: ['gc' | 'shallow' | 'nodeModules' | 'junk']。 */
export async function clean(ST_ROOT, userDir, name, actions, { dryRun = true } = {}) {
    const target = resolveExtension(ST_ROOT, userDir, name);
    if (!target) return { ok: false, reason: 'not-found' };
    const before = breakdown(target.path);
    const results = [];
    const want = new Set((actions || []).filter((item) => typeof item === 'string'));

    const report = (action, ok, detail, freedBytes = 0) => results.push({
        action, ok, detail, freedMB: Number((freedBytes / 1024 / 1024).toFixed(2)),
    });

    // 1) git gc：保留完整历史，只压实对象（安全）
    if (want.has('gc') && target.isRepo) {
        if (dryRun) {
            report('gc', true, '会执行 git gc --prune=now（保留历史，只压实对象）');
        } else {
            const result = await run('git', ['gc', '--prune=now', '--quiet'], target.path);
            report('gc', result.code === 0, result.code === 0 ? '已完成 git gc' : (result.err || 'git gc 失败'));
        }
    }

    // 2) 变浅：把历史裁到一次检出（危险，会丢历史与回滚能力）
    if (want.has('shallow') && target.isRepo) {
        const branch = (await gitInfo(target.path))?.branch;
        if (!isSafeGitBranch(branch)) {
            report('shallow', false, '当前分支名不安全或无法确定（detached HEAD），跳过');
        } else if (dryRun) {
            report('shallow', true, `会 git fetch --depth=1 origin ${branch} 并清 reflog（历史不可回滚）`);
        } else {
            const fetch = await run('git', ['fetch', '--depth=1', '--', 'origin', branch], target.path, 300_000);
            // fetch 失败时绝不能清 reflog / gc：既没变浅，又把不可达对象和回滚点全删了
            if (fetch.code !== 0) {
                report('shallow', false, fetch.err || 'fetch 失败');
            } else {
                await run('git', ['reflog', 'expire', '--expire=now', '--all'], target.path);
                const gc = await run('git', ['gc', '--prune=now', '--aggressive', '--quiet'], target.path, 300_000);
                report('shallow', gc.code === 0, gc.code === 0 ? '历史已裁到 1 层' : (gc.err || 'gc 失败'));
            }
        }
    }

    // 3) node_modules / __pycache__ 等：直接删（扩展若依赖会在下次使用时重新装或报错）
    if (want.has('nodeModules')) {
        const dirs = [];
        const collect = (current) => {
            let items;
            try { items = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
            for (const item of items) {
                if (!item.isDirectory() || item.isSymbolicLink()) continue;
                const full = path.join(current, item.name);
                if (JUNK_DIRS.has(item.name)) { dirs.push(full); continue; }
                collect(full);
            }
        };
        collect(target.path);
        if (!dirs.length) {
            report('nodeModules', true, '没有可删的依赖目录');
        } else if (dryRun) {
            report('nodeModules', true, `会删除 ${dirs.length} 个依赖/缓存目录（如 ${path.relative(target.path, dirs[0])}）`);
        } else {
            let freed = 0;
            let removed = 0;
            const failed = [];
            for (const dir of dirs) {
                const size = breakdown(dir).total;
                try {
                    fs.rmSync(dir, { recursive: true, force: true });
                    freed += size;
                    removed += 1;
                } catch (error) {
                    // 以前这里 catch 掉还照样报成功：用户以为清完了，实际一个没删
                    failed.push({ path: path.relative(target.path, dir), reason: String(error?.message || error) });
                }
            }
            report('nodeModules', failed.length === 0,
                failed.length
                    ? `删除 ${dirs.length} 个目录：成功 ${removed}、失败 ${failed.length}（权限不足或被占用）`
                    : `删除了 ${dirs.length} 个目录`,
                freed);
        }
    }

    // 4) 垃圾文件：*.bak / *.log / .DS_Store 等（只删文件，不删目录）
    if (want.has('junk')) {
        const files = [];
        const collect = (current) => {
            let items;
            try { items = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
            for (const item of items) {
                const full = path.join(current, item.name);
                if (item.isSymbolicLink()) continue;
                if (item.isDirectory()) {
                    if (item.name === '.git' || JUNK_DIRS.has(item.name)) continue;
                    collect(full);
                    continue;
                }
                if (item.isFile() && JUNK_FILE_RE.test(item.name)) files.push(full);
            }
        };
        collect(target.path);
        if (!files.length) {
            report('junk', true, '没有可删的垃圾文件');
        } else if (dryRun) {
            report('junk', true, `会删除 ${files.length} 个文件（如 ${path.relative(target.path, files[0])}）`);
        } else {
            let freed = 0;
            let removed = 0;
            let failed = 0;
            for (const file of files) {
                let size = 0;
                try { size = fs.statSync(file).size; } catch { /* ignore */ }
                try {
                    safeFs.removeFileSync(file, { label: 'junk' });
                    freed += size;
                    removed += 1;
                } catch { failed += 1; }
            }
            report('junk', failed === 0,
                failed ? `删除 ${files.length} 个文件：成功 ${removed}、失败 ${failed}` : `删除了 ${files.length} 个文件`,
                freed);
        }
    }

    const after = dryRun ? before : breakdown(target.path);
    return {
        ok: results.every((item) => item.ok),
        name: target.name,
        dryRun,
        beforeMB: Number((before.total / 1024 / 1024).toFixed(2)),
        afterMB: Number((after.total / 1024 / 1024).toFixed(2)),
        savedMB: Number(((before.total - after.total) / 1024 / 1024).toFixed(2)),
        results,
    };
}
