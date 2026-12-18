<#
小美化集 · Windows 一键安装 / 更新（PowerShell）

用法（在酒馆根目录的 PowerShell 里运行，或者让脚本自动找）：
  irm <脚本地址> | iex
  # 也可以先下载再运行：
  powershell -NoProfile -ExecutionPolicy Bypass -File .\oneclick-install.ps1

旧版用户重跑同一个脚本就是更新；没装过会自动 clone。
如果安装器因旧版插件冲突失败，会询问是否允许卸载旧版插件并全量重装（包括图像处理/头像优化插件）。
#>

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$St = ''
for ($argIndex = 0; $argIndex -lt $args.Count; $argIndex++) {
    if ($args[$argIndex] -in @('-St', '--st') -and ($argIndex + 1) -lt $args.Count) {
        $St = [string]$args[$argIndex + 1]
        $argIndex++
    }
}
$script:Step = '启动'
$script:StepNo = 0
$script:Log = Join-Path $HOME 'oneclick-install.log'
$script:TranscriptOn = $false
$script:PythonExe = $null
$script:PillowOk = $false
try {
    Start-Transcript -Path $script:Log -Force | Out-Null
    $script:TranscriptOn = $true
} catch { }

function Say([string]$Message) { Write-Host $Message }
function Step([string]$Message) {
    $script:StepNo++
    $script:Step = $Message
    Say ''
    Say ("【{0}】{1}" -f $script:StepNo, $Message)
}

function Invoke-Capture {
    param(
        [Parameter(Mandatory = $true)][string]$File,
        [Parameter(Mandatory = $true)][string[]]$ArgumentList
    )
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $lines = & $File @ArgumentList 2>&1
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $old
    }
    $text = ($lines | Out-String).TrimEnd()
    if ($text) {
        try { Add-Content -LiteralPath $script:Log -Value $text -Encoding UTF8 } catch { }
    }
    return [pscustomobject]@{ Code = [int]$code; Output = $text }
}

function Test-StRoot([string]$Dir) {
    if ([string]::IsNullOrWhiteSpace($Dir)) { return $false }
    try {
        return ((Test-Path -LiteralPath (Join-Path $Dir 'server.js') -PathType Leaf) -and
                (Test-Path -LiteralPath (Join-Path $Dir 'data') -PathType Container) -and
                (Test-Path -LiteralPath (Join-Path $Dir 'config.yaml') -PathType Leaf))
    } catch { return $false }
}

function Test-DockerRoot([string]$Dir) {
    if ([string]::IsNullOrWhiteSpace($Dir)) { return $false }
    try {
        return ((Test-Path -LiteralPath (Join-Path $Dir 'config\config.yaml') -PathType Leaf) -and
                (Test-Path -LiteralPath (Join-Path $Dir 'data') -PathType Container) -and
                (Test-Path -LiteralPath (Join-Path $Dir 'plugins') -PathType Container) -and
                -not (Test-Path -LiteralPath (Join-Path $Dir 'server.js') -PathType Leaf))
    } catch { return $false }
}

function Find-StRoot {
    if (-not [string]::IsNullOrWhiteSpace($St)) {
        if (-not (Test-Path -LiteralPath $St -PathType Container)) { throw "你给的酒馆目录不存在：$St" }
        $p = (Resolve-Path -LiteralPath $St).Path
        if (-not (Test-StRoot $p)) { throw "这个目录不像酒馆根目录（需要 server.js、data、config.yaml）：$p" }
        return $p
    }
    $here = (Get-Location).Path
    if (Test-StRoot $here) { return $here }
    $found = New-Object System.Collections.Generic.List[string]
    foreach ($p in @((Join-Path $HOME 'SillyTavern'), (Join-Path $HOME 'sillytavern'), (Join-Path $HOME 'SillyTavern-1.19.0'), (Join-Path $HOME 'SillyTavern-1.19.1'))) {
        if (Test-StRoot $p) { $found.Add((Resolve-Path -LiteralPath $p).Path) }
    }
    try {
        $servers = Get-ChildItem -LiteralPath $HOME -Filter 'server.js' -File -Recurse -Depth 4 -ErrorAction SilentlyContinue
        foreach ($f in $servers) {
            if (Test-StRoot $f.DirectoryName) { $found.Add($f.DirectoryName) }
        }
    } catch { }
    $uniq = @($found | Where-Object { $_ } | Sort-Object -Unique)
    if ($uniq.Count -eq 1) { return $uniq[0] }
    if ($uniq.Count -eq 0) {
        throw '没找到酒馆目录（要有 server.js、data、config.yaml）。请先安装并至少打开一次酒馆，或在酒馆文件夹里打开 PowerShell 后再运行。'
    }
    Say '找到多个酒馆目录，不能自动确定：'
    foreach ($p in $uniq) { Say "  - $p" }
    throw '请在要更新的那个酒馆文件夹里打开 PowerShell 再运行。'
}

function Get-ConfigPort([string]$Root) {
    $p = Join-Path $Root 'config.yaml'
    foreach ($line in (Get-Content -LiteralPath $p -ErrorAction SilentlyContinue)) {
        if ($line -match '^\s*port:\s*(\d+)') { return [int]$Matches[1] }
    }
    return 8000
}

function Find-PythonExe {
    $candidates = New-Object System.Collections.Generic.List[string]
    foreach ($name in @('python', 'python3', 'py')) {
        $cmd = Get-Command $name -ErrorAction SilentlyContinue
        # install.mjs 用 spawnSync 直接启动 Python；.cmd/.bat 包装器在 Node 里不能直接执行，所以只收 .exe。
        if ($cmd -and $cmd.Source -match '\.exe$') { $candidates.Add($cmd.Source) }
    }
    foreach ($root in @("$env:LOCALAPPDATA\Programs\Python", "$env:ProgramFiles\Python", "${env:ProgramFiles(x86)}\Python")) {
        if (Test-Path -LiteralPath $root -PathType Container) {
            try {
                foreach ($exe in (Get-ChildItem -LiteralPath $root -Filter 'python.exe' -File -Recurse -Depth 3 -ErrorAction SilentlyContinue)) {
                    $candidates.Add($exe.FullName)
                }
            } catch { }
        }
    }
    foreach ($candidate in ($candidates | Sort-Object -Unique)) {
        $r = Invoke-Capture -File $candidate -ArgumentList @('-c', 'import sys; print(sys.version_info[0])')
        if ($r.Code -eq 0 -and $r.Output.Trim() -eq '3') { return $candidate }
    }
    return $null
}

function Ensure-Python {
    $py = Find-PythonExe
    if (-not $py) {
        $winget = Get-Command winget -ErrorAction SilentlyContinue
        if ($winget) {
            Say '  · 没检测到可用的 Python 3，尝试用 winget 自动安装 Python 3.12（首次可能要几分钟；如弹权限请允许）…'
            $w = Invoke-Capture -File 'winget' -ArgumentList @('install', '--id', 'Python.Python.3.12', '--exact', '--scope', 'user', '--silent', '--accept-package-agreements', '--accept-source-agreements')
            if ($w.Code -ne 0) { Say '  ⚠ winget 安装 Python 没有成功；继续安装核心功能（图像处理可能不可用）。' }
            $py = Find-PythonExe
        } else {
            Say '  ⚠ 这台 Windows 没检测到 Python，也没有 winget；继续安装核心功能（图像处理可能不可用）。'
        }
    }
    if (-not $py) { return }
    $script:PythonExe = $py
    $pdir = Split-Path -Parent $py
    if (($env:Path -split ';') -notcontains $pdir) { $env:Path = "$pdir;$env:Path" }
    Say "  · Python：$py"
    $pr = Invoke-Capture -File $py -ArgumentList @('-m', 'pip', 'install', '--disable-pip-version-check', '--quiet', 'pillow')
    if ($pr.Code -ne 0) {
        Say '  ⚠ Python 可用，但 Pillow 安装失败；去重仍可用，头像缩图 / 背景压缩 / 预模糊会不可用。'
    } else {
        $script:PillowOk = $true
        Say '  ✓ Pillow 已就绪（头像缩图 / 背景压缩 / 预模糊 / 去重可用）'
    }
}

function Invoke-RepoGit {
    param(
        [Parameter(Mandatory = $true)][string]$Label,
        [Parameter(Mandatory = $true)][string[]]$Direct,
        [Parameter(Mandatory = $true)][string[]]$Mirror,
        [string]$CleanupPath = ''
    )
    $opts = @('-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=20')
    $r = Invoke-Capture -File 'git' -ArgumentList ($opts + $Direct)
    if ($r.Code -eq 0) {
        Say "  ✓ $Label 已获取"
        return
    }
    Say "  · 直连 GitHub 没成功，自动换 Git 镜像重试（可能还需等一会）…"
    if ($CleanupPath) {
        Remove-Item -LiteralPath $CleanupPath -Recurse -Force -ErrorAction SilentlyContinue
    }
    $r2 = Invoke-Capture -File 'git' -ArgumentList ($opts + $Mirror)
    if ($r2.Code -ne 0) { throw "$Label 从直连和 Git 镜像都拉取失败。请把这一屏截图发给发布者。" }
    Say "  ✓ $Label 已从 Git 镜像获取"
}

function Test-RepoComplete {
    param(
        [Parameter(Mandatory = $true)][string]$Repo,
        [Parameter(Mandatory = $true)][string[]]$Required
    )
    if (-not (Test-Path -LiteralPath (Join-Path $Repo '.git'))) { return $false }
    $head = Invoke-Capture -File 'git' -ArgumentList @('-C', $Repo, 'rev-parse', '--verify', 'HEAD')
    if ($head.Code -ne 0) { return $false }
    $inside = Invoke-Capture -File 'git' -ArgumentList @('-C', $Repo, 'rev-parse', '--is-inside-work-tree')
    if ($inside.Code -ne 0) { return $false }
    $deleted = Invoke-Capture -File 'git' -ArgumentList @('-C', $Repo, 'ls-files', '-d')
    if ($deleted.Code -ne 0 -or $deleted.Output.Trim()) { return $false }
    foreach ($rel in $Required) {
        if (-not (Test-Path -LiteralPath (Join-Path $Repo $rel) -PathType Leaf)) { return $false }
    }
    return $true
}

function Remove-OldRepoBackups {
    param([string]$Repo, [int]$Keep = 3)
    $parent = Split-Path -Parent $Repo
    $leaf = Split-Path -Leaf $Repo
    $backups = @(Get-ChildItem -LiteralPath $parent -Directory -Filter "$leaf.old-*" -ErrorAction SilentlyContinue | Sort-Object Name -Descending)
    if ($backups.Count -le $Keep) { return }
    foreach ($old in ($backups | Select-Object -Skip $Keep)) {
        Remove-Item -LiteralPath $old.FullName -Recurse -Force -ErrorAction SilentlyContinue
        Say "  · 清理更旧的仓库备份（只保留最新 $Keep 份）：$($old.FullName)"
    }
}

function Backup-RepoDirectory {
    param([string]$Repo)
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $bak = "$Repo.old-$stamp"
    $n = 1
    while (Test-Path -LiteralPath $bak) { $bak = "$Repo.old-$stamp-$n"; $n++ }
    Move-Item -LiteralPath $Repo -Destination $bak
    Remove-OldRepoBackups -Repo $Repo -Keep 3
    return $bak
}

function Test-RepoPullSafe {
    param([string]$Repo)
    $dirty = Invoke-Capture -File 'git' -ArgumentList @('-C', $Repo, 'status', '--porcelain')
    if ($dirty.Code -ne 0 -or $dirty.Output.Trim()) { return $false }
    $ahead = Invoke-Capture -File 'git' -ArgumentList @('-C', $Repo, 'rev-list', '--count', '@{u}..HEAD')
    if ($ahead.Code -ne 0 -or $ahead.Output.Trim() -ne '0') { return $false }
    return $true
}

function Install-FrontClone([string]$Dest) {
    Invoke-RepoGit '前端小美化集' @('-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=20', 'clone', '--depth', '1', 'https://github.com/GlacierCifer/ST-Model-Display.git', $Dest) @('-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=20', 'clone', '--depth', '1', 'https://gh.catmak.name/github.com/GlacierCifer/ST-Model-Display.git', $Dest) -CleanupPath $Dest
}

function Update-Or-CloneBackend([string]$Root, [string]$Repo) {
    $required = @('install.mjs', 'install.sh', 'VERSION', 'services\plugins\tavern-tools\index.mjs', 'services\plugins\tavern-tools\avatar\index.mjs')
    Remove-OldRepoBackups -Repo $Repo -Keep 3
    if (Test-Path -LiteralPath $Repo) {
        $problem = ''
        if (-not (Test-RepoComplete $Repo $required)) {
            if (Test-Path -LiteralPath (Join-Path $Repo '.git')) {
                $problem = '后端源码仓库不完整（Git 损坏或缺少关键文件，可能是上次克隆被中断）'
            } else {
                $problem = '旧源码目录不是 git 仓库'
            }
        } elseif (-not (Test-RepoPullSafe $Repo)) {
            $problem = '后端源码有本地改动或未推送提交'
        }
        if ($problem) {
            $bak = Backup-RepoDirectory $Repo
            Say "  · $problem，已备份原目录并准备重新拉取最新版本：$bak（同一目录只保留最新 3 份备份）"
        }
    }
    if (Test-Path -LiteralPath $Repo) {
        Say '  · 检测到旧后端源码，直接更新（不会重新 clone）…'
        Invoke-RepoGit '后端源码' @('-C', $Repo, 'pull', '--ff-only') @('-C', $Repo, '-c', 'remote.origin.url=https://gh.catmak.name/github.com/GlacierCifer/stmd-server.git', 'pull', '--ff-only')
        if (-not (Test-RepoComplete $Repo $required)) {
            $bak = Backup-RepoDirectory $Repo
            Say "  · 更新后源码仍不完整（缺关键文件或 Git 检出损坏），已备份并重新克隆：$bak"
            Invoke-RepoGit '后端源码' @('-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=20', 'clone', '--depth', '1', 'https://github.com/GlacierCifer/stmd-server.git', $Repo) @('-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=20', 'clone', '--depth', '1', 'https://gh.catmak.name/github.com/GlacierCifer/stmd-server.git', $Repo) -CleanupPath $Repo
        }
    } else {
        Say '  · 没有旧源码，首次拉取后端…'
        Invoke-RepoGit '后端源码' @('-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=20', 'clone', '--depth', '1', 'https://github.com/GlacierCifer/stmd-server.git', $Repo) @('-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=20', 'clone', '--depth', '1', 'https://gh.catmak.name/github.com/GlacierCifer/stmd-server.git', $Repo) -CleanupPath $Repo
    }
    if (-not (Test-RepoComplete $Repo $required)) {
        throw '后端源码已拉取，但仍缺少 install.mjs / VERSION / 内置插件等关键文件。请把这一屏和日志发给发布者。'
    }
}

function Update-Or-CloneFront([string]$Root) {
    $required = @('manifest.json', 'bundle.js', 'style.css')
    $dirs = New-Object System.Collections.Generic.List[string]
    $global = Join-Path $Root 'public\scripts\extensions\third-party\ST-Model-Display'
    if (Test-Path -LiteralPath $global -PathType Container) { $dirs.Add($global) }
    $dataRoot = Join-Path $Root 'data'
    if (Test-Path -LiteralPath $dataRoot -PathType Container) {
        try {
            foreach ($u in (Get-ChildItem -LiteralPath $dataRoot -Directory -ErrorAction SilentlyContinue)) {
                $d = Join-Path $u.FullName 'extensions\ST-Model-Display'
                if (Test-Path -LiteralPath $d -PathType Container) { $dirs.Add($d) }
            }
        } catch { }
    }
    $uniq = @($dirs | Sort-Object -Unique)
    if ($uniq.Count -eq 0) {
        $dest = Join-Path $Root 'data\default-user\extensions\ST-Model-Display'
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null
        Say '  · 首次安装前端小美化集…'
        Install-FrontClone $dest
        if (-not (Test-RepoComplete $dest $required)) {
            throw '前端源码已拉取，但仍缺少 manifest.json / bundle.js / style.css。请把日志发给发布者。'
        }
        return
    }
    foreach ($existing in $uniq) { Remove-OldRepoBackups -Repo $existing -Keep 3 }
    foreach ($d in $uniq) {
        $complete = Test-RepoComplete $d $required
        if ($complete -and -not (Test-RepoPullSafe $d)) {
            $bak = Backup-RepoDirectory $d
            Say "  · 前端有本地改动或未推送提交，已备份原目录并重新拉取最新版本：$bak（同一目录只保留最新 3 份备份）"
            Install-FrontClone $d
            if (-not (Test-RepoComplete $d $required)) {
                throw '前端源码已拉取，但仍缺少 manifest.json / bundle.js / style.css。请把日志发给发布者。'
            }
            continue
        }
        if ($complete) {
            Say '  · 检测到旧前端小美化集，直接更新…'
            Invoke-RepoGit '前端小美化集' @('-C', $d, 'pull', '--ff-only') @('-C', $d, '-c', 'remote.origin.url=https://gh.catmak.name/github.com/GlacierCifer/ST-Model-Display.git', 'pull', '--ff-only')
        }
        if (Test-RepoComplete $d $required) { continue }
        $fileComplete = $true
        foreach ($rel in $required) {
            if (-not (Test-Path -LiteralPath (Join-Path $d $rel) -PathType Leaf)) { $fileComplete = $false }
        }
        if ((Test-Path -LiteralPath (Join-Path $d '.git')) -or -not $fileComplete) {
            if (Test-Path -LiteralPath (Join-Path $d '.git')) {
                $why = '前端源码仓库不完整（Git 损坏或缺少关键文件）'
            } else {
                $why = '前端目录不完整且不是 git 安装'
            }
            $bak = Backup-RepoDirectory $d
            Say "  · $why，已备份并重新拉取最新版本：$bak（同一目录只保留最新 3 份备份）"
            Install-FrontClone $d
            if (-not (Test-RepoComplete $d $required)) {
                throw '前端源码已拉取，但仍缺少 manifest.json / bundle.js / style.css。请把日志发给发布者。'
            }
        } else {
            Say "  ⚠ 这个前端目录文件完整但不是 git 安装，脚本不改它：$d（请在酒馆扩展管理器里更新）"
        }
    }
}

function Stop-RunningSt([int]$Port) {
    $conn = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $conn) { Say '  · 酒馆当前没有运行'; return }
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($conn.OwningProcess)" -ErrorAction SilentlyContinue
    if (-not $proc -or $proc.Name -ne 'node.exe' -or $proc.CommandLine -notmatch 'server\.js') {
        throw "端口 $Port 被其他程序占用，不能自动停掉它。请先关闭占用程序，或重启电脑后再试。"
    }
    $parentId = $proc.ParentProcessId
    Say "  · 检测到正在运行的酒馆（PID $($proc.ProcessId)），先停掉它…"
    Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 700
    $par = Get-CimInstance Win32_Process -Filter "ProcessId=$parentId" -ErrorAction SilentlyContinue
    if ($par -and $par.Name -match '^cmd\.exe$' -and $par.CommandLine -match '(Start|开始).*\.bat') {
        Stop-Process -Id $par.ProcessId -Force -ErrorAction SilentlyContinue
    }
}

function Start-StAndWait([string]$Root, [int]$Port) {
    $start = @('Start.bat', '开始.bat', 'start.bat') | ForEach-Object { Join-Path $Root $_ } | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if (-not $start) { throw '已安装，但找不到 Start.bat / 开始.bat，无法自动重启。请用原来方式启动酒馆，然后刷新页面。' }
    Say "  · 用原来的 $([IO.Path]::GetFileName($start)) 重启酒馆…"
    Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', ([IO.Path]::GetFileName($start)) -WorkingDirectory $Root -WindowStyle Normal | Out-Null
    Say "  · 等待酒馆开始响应（最多 180 秒）…"
    for ($i = 0; $i -lt 180; $i++) {
        Start-Sleep -Seconds 1
        try {
            $r = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/" -TimeoutSec 2 -ErrorAction Stop
            if ($r.StatusCode -ge 200 -and $r.StatusCode -lt 400) { return }
        } catch {
            if ($_.Exception.Response -and [int]$_.Exception.Response.StatusCode -lt 500) { return }
        }
    }
    throw "酒馆重启后 180 秒内没有响应。请查看新开的酒馆窗口，并把这一屏截图发给发布者。"
}

function Ask-ReinstallByConflict {
    Say '  ✗ 后端安装器执行失败，可能是旧版本插件冲突。'
    Say '  ---- 日志最后几行 ----'
    try { Get-Content -LiteralPath $script:Log -Tail 12 | ForEach-Object { Say $_ } } catch { }
    Say ''
    Write-Host ''
    Write-Host '安装没成功，多半是以前装过旧版，旧文件和新文件打架了。'
    Write-Host '要我先把旧版清理掉，再重新装一次吗？（聊天记录、角色卡、你保存的设置都不会删）'
    $reply = Read-Host '输入 1 = 清理后重新装一次；输入 2 = 先不弄了，退出（默认 2）'
    if ($reply -notmatch '^(1|y|yes|是)$') { return $false }
    return $true
}

$exitCode = 0
try {
    Say '小美化集 · Windows 一键安装/更新'
    $dockerCandidate = $null
    if (-not [string]::IsNullOrWhiteSpace($St) -and (Test-DockerRoot $St)) {
        $dockerCandidate = $St
    } elseif (Test-DockerRoot (Get-Location).Path) {
        $dockerCandidate = (Get-Location).Path
    }
    if ($dockerCandidate) {
        Say ''
        Say "检测到 Docker 四卷布局（config / data / plugins / extensions）：$dockerCandidate"
        Say 'Windows PowerShell 版一键脚本还没有直接操作 Docker 容器的安装/卸载逻辑，请改用 WSL 里的 Linux bash 版：'
        Say '  wsl'
        Say '  curl -fsSL https://raw.githubusercontent.com/GlacierCifer/stmd-server/main/scripts/oneclick-install.sh | sudo bash'
        Say '或在 Linux 宿主机执行同一条命令；详见 README 的 Docker 章节。'
        Say '（这个限制不影响普通 Windows 酒馆安装；普通安装继续用本脚本即可。）'
        exit 2
    }
    Step '识别环境并查找酒馆目录'
    $ST = Find-StRoot
    Set-Location -LiteralPath $ST
    Say "  · 平台：Windows PowerShell $($PSVersionTable.PSVersion)"
    Say "  · 酒馆目录：$ST"
    $Port = Get-ConfigPort $ST
    Say "  · 酒馆端口：$Port"

    Step '检查 Node / Git'
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw '找不到 node。请确认酒馆可以正常启动。' }
    $nr = Invoke-Capture -File 'node' -ArgumentList @('-v')
    if ($nr.Code -ne 0) { throw "node -v 失败：$($nr.Output)" }
    if ($nr.Output -notmatch '^v(\d+)' -or [int]$Matches[1] -lt 20) { throw "Node 版本低于 20，酒馆 1.19.1 需要 Node ≥ 20（当前：$($nr.Output)）。" }
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) { throw '找不到 git。请先安装 Git for Windows。' }
    Say "  · 已就绪：$($nr.Output.Trim()) · $((Invoke-Capture -File 'git' -ArgumentList @('--version')).Output.Trim())"
    Ensure-Python

    Step '拉取/更新后端源码（stmd-server）'
    $Repo = Join-Path $ST 'stmd-server'
    Update-Or-CloneBackend $ST $Repo
    if (-not (Test-Path -LiteralPath (Join-Path $Repo 'install.mjs'))) { throw '后端源码拉下来了，但找不到 install.mjs。请把这一屏发给发布者。' }

    Step '暂停旧酒馆并运行后端安装器'
    $svc = Join-Path $HOME '.tavern-tools\services.ps1'
    if (Test-Path -LiteralPath $svc) {
        Say '  · 暂停旧的辅助服务（去重 / 预模糊）…'
        $svcStop = Invoke-Capture -File 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $svc, 'stop')
        if ($svcStop.Code -ne 0) { Say '  ⚠ 旧辅助服务停止失败（继续）' }
    }
    Stop-RunningSt $Port
    $installArgs = @((Join-Path $Repo 'install.mjs'), '--st', $ST)
    if ($script:PythonExe) { $installArgs += @('--python', $script:PythonExe) }
    $install = Invoke-Capture -File 'node' -ArgumentList $installArgs
    if ($install.Code -ne 0) {
        if (Ask-ReinstallByConflict) {
            Say '  · 你已同意：先卸载旧版插件，再全量重新安装（含图像处理 / 头像优化插件）…'
            $u = Invoke-Capture -File 'node' -ArgumentList @((Join-Path $Repo 'install.mjs'), '--uninstall', '--purge', '--st', $ST)
            if ($u.Code -ne 0) { throw '卸载旧版插件失败。请把这一屏截图发给发布者。' }
            $install = Invoke-Capture -File 'node' -ArgumentList $installArgs
            if ($install.Code -ne 0) { throw '全量重装仍然失败。请把这一屏截图发给发布者。' }
            Say '  ✓ 旧版插件已卸载，并已全量重新安装（含图像处理 / 头像优化插件）'
        } else {
            throw '安装器失败，旧版冲突尚未处理；已取消全量重装。请把这一屏截图发给发布者。'
        }
    }
    Say '  ✓ 后端安装器执行完成'

    if ($script:PillowOk -and $script:PythonExe -and (Test-Path -LiteralPath $svc)) {
        Say '  · 启动去重 / 预模糊辅助服务…'
        $svcArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$svc`"", 'start')
        Start-Process -FilePath 'powershell.exe' -ArgumentList $svcArgs -WindowStyle Hidden | Out-Null
        Start-Sleep -Milliseconds 800
        Say '  ✓ 辅助服务已启动（maintenance / blur）'
    } elseif (-not $script:PillowOk) {
        Say '  ⚠ 没有可用的 Python + Pillow，跳过辅助服务（头像 / 背景压缩 / 预模糊 / 去重可能不可用）'
    }

    Step '更新/安装前端「小美化集」'
    Update-Or-CloneFront $ST

    Step '重启酒馆并等待响应'
    Start-StAndWait $ST $Port
    Say "  ✓ 酒馆已重启：http://127.0.0.1:$Port/"

    Step '安装后自检：图像 / 去重能力'
    try {
        $status = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/plugins/tavern-tools/status" -TimeoutSec 12 -ErrorAction Stop
        if (-not $status -or -not $status.capabilities) { throw '状态接口没有返回 capabilities' }
        $bad = 0
        foreach ($key in @('dedupe', 'avatar', 'bgShrink', 'personaAvatar')) {
            $cap = $status.capabilities.$key
            $label = if ($cap.label) { $cap.label } else { $key }
            if ($cap.available -eq $true) {
                Say "  ✓ $label"
            } else {
                $bad++
                $why = if ($cap.reason) { $cap.reason } else { '没有返回原因，可能是组件没装' }
                Say "  ✗ $label 不可用 —— $why"
            }
        }
        if ($status.capabilities.avatar -and $status.capabilities.avatar.available -eq $true -and $status.capabilities.avatar.linked -eq $false) {
            Say '  ⚠ 角色卡头像优化的符号链接没建好：public/avatar-display 缺失'
        }
        if ($bad -gt 0) {
            Say "  ⚠ 有 $bad 项图像 / 去重功能没装好；重新运行同一条一键命令会自动补装。"
        } else {
            Say '  ✓ 图像处理 / 去重相关能力全部可用。'
        }
    } catch {
        Say "  ⚠ 自动读取功能状态没有成功：$($_.Exception.Message)"
        Say '   请到酒馆「测试中」看哪一项显示「后端不可用」，有就截图发给发布者。'
    }

    Say ''
    Say '================ 全部完成 ================'
    Say "后端版本：$((Get-Content -LiteralPath (Join-Path $Repo 'VERSION') -Raw).Trim())"
    $manifest = Join-Path $ST 'data\default-user\extensions\ST-Model-Display\manifest.json'
    if (Test-Path -LiteralPath $manifest) {
        try {
            $manifestData = Get-Content -LiteralPath $manifest -Raw -Encoding UTF8 | ConvertFrom-Json
            Say "小美化集：$($manifestData.version)"
        } catch { }
    }
    Say "酒馆地址：http://127.0.0.1:$Port/"
    Say '接下来：到酒馆「扩展 → 小美化集 → 测试中」勾选「这台机器装了后端扩展」。'
    Say "日志：$($script:Log)"
    Say '如果出错，请把上面「一键脚本出错了」那一屏截图发给发布者。'
    exit 0
} catch {
    $err = $_
    if ($script:TranscriptOn) { try { Stop-Transcript | Out-Null } catch { }; $script:TranscriptOn = $false }
    Write-Host ''
    Write-Host '============= 一键脚本出错了 =============' -ForegroundColor Red
    Write-Host "步骤：$($script:Step)"
    Write-Host "原因：$($err.Exception.Message)"
    Write-Host "位置：$($err.InvocationInfo.PositionMessage.Trim())"
    Write-Host "完整日志：$($script:Log)"
    if (Test-Path -LiteralPath $script:Log) {
        Write-Host '---- 日志最后几行 ----'
        try { Get-Content -LiteralPath $script:Log -Tail 12 | ForEach-Object { Write-Host $_ } } catch { }
    }
    Write-Host '请把这一屏截图发给发布者。'
    Write-Host '=========================================='
    $exitCode = 1
} finally {
    if ($script:TranscriptOn) { try { Stop-Transcript | Out-Null } catch { } }
}
exit $exitCode
