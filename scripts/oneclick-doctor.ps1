# 小美化集 · Windows 一键体检（只读诊断，不改任何东西）
#
# 用法（在酒馆文件夹的 PowerShell 里，或让脚本自己找）：
#   irm 脚本地址 | iex
#   powershell -NoProfile -ExecutionPolicy Bypass -File .\oneclick-doctor.ps1
#
# 会生成一份可截图的报告；同时保存到 用户目录\tavern-health-report.txt

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$script:Out = New-Object System.Collections.ArrayList
$script:Fails = 0
$script:Warns = 0
$StArg = ''
for ($argIndex = 0; $argIndex -lt $args.Count; $argIndex++) {
    if ($args[$argIndex] -in @('-St', '--st') -and ($argIndex + 1) -lt $args.Count) {
        $StArg = [string]$args[$argIndex + 1]
        $argIndex++
    }
}

function Say([string]$Message) {
    Write-Host $Message
    [void]$script:Out.Add($Message)
}
function Ok([string]$Message) { Say "  [OK]   $Message" }
function Warn([string]$Message) { $script:Warns++; Say "  [!]    $Message" }
function Bad([string]$Message) { $script:Fails++; Say "  [X]    $Message" }
function Info([string]$Message) { Say "  [i]    $Message" }
function Section([string]$Message) { Say ''; Say "【$Message】" }

function Try-Native {
    param([string]$File, [string[]]$ArgumentList)
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $lines = & $File @ArgumentList 2>&1
        $code = $LASTEXITCODE
        $text = ($lines | Out-String).Trim()
    } catch {
        $code = -1
        $text = $_.Exception.Message
    } finally {
        $ErrorActionPreference = $old
    }
    return [pscustomobject]@{ Code = [int]$code; Text = $text }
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
    if (-not [string]::IsNullOrWhiteSpace($StArg)) {
        if (Test-Path -LiteralPath $StArg -PathType Container) {
            $p = (Resolve-Path -LiteralPath $StArg).Path
            if (Test-StRoot $p) { return $p }
        }
        return $null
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
            if ($f.FullName -match '\\node_modules\\') { continue }
            if (Test-StRoot $f.DirectoryName) { $found.Add($f.DirectoryName) }
        }
    } catch { }
    $uniq = @($found | Where-Object { $_ } | Sort-Object -Unique)
    if ($uniq.Count -eq 0) { return $null }
    if ($uniq.Count -gt 1) {
        Warn "找到多个酒馆目录，下面的检查按第一个进行：$($uniq[0])"
        foreach ($p in $uniq) { Info "候选：$p" }
    }
    return $uniq[0]
}

function Get-ConfigPort([string]$Root) {
    try {
        foreach ($line in (Get-Content -LiteralPath (Join-Path $Root 'config.yaml') -Encoding UTF8 -ErrorAction Stop)) {
            if ($line -match '^\s*port\s*:\s*(\d+)') { return [int]$Matches[1] }
        }
    } catch { }
    return 8000
}

function Find-PythonCandidate {
    $candidates = New-Object System.Collections.Generic.List[string]
    foreach ($name in @('python', 'python3', 'py')) {
        $cmd = Get-Command $name -ErrorAction SilentlyContinue
        # install.mjs 用 spawnSync 直接启动 Python，.cmd/.bat 包装器不可靠；只收 .exe。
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
        $r = Try-Native $candidate @('-c', 'import sys; print(sys.version_info[0])')
        if ($r.Code -eq 0 -and $r.Text.Trim() -eq '3') { return $candidate }
    }
    return $null
}

function Invoke-Doctor {
    Say '小美化集 · Windows 一键体检报告'
    Say '只读诊断，不改动文件'
    Say "时间：$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz')"

    $dockerCandidate = $null
    if (-not [string]::IsNullOrWhiteSpace($StArg) -and (Test-DockerRoot $StArg)) { $dockerCandidate = $StArg }
    elseif (Test-DockerRoot (Get-Location).Path) { $dockerCandidate = (Get-Location).Path }
    if ($dockerCandidate) {
        Section '0. Docker 四卷布局'
        Warn "检测到 Docker 四卷布局：$dockerCandidate"
        Info 'Windows PowerShell 版体检还没有 Docker 分支；请在 WSL / Linux 终端运行 bash 版体检：'
        Info '  curl -fsSL https://raw.githubusercontent.com/GlacierCifer/stmd-server/main/scripts/oneclick-doctor.sh | bash'
        Info '或在四目录里执行：bash oneclick-doctor.sh --st /path/to/docker'
        return
    }

    Section '0. 设备 / 系统'
    Info "平台：Windows PowerShell $($PSVersionTable.PSVersion)"
    try {
        $os = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
        $cs = Get-CimInstance Win32_ComputerSystem -ErrorAction SilentlyContinue
        if ($os) { Info "系统：$($os.Caption) $($os.Version) · 架构 $($env:PROCESSOR_ARCHITECTURE)" }
        if ($cs) { Info "设备：$($cs.Manufacturer) $($cs.Model)" }
    } catch { }
    Info "用户：$env:USERNAME · HOME=$HOME · 计算机名=$env:COMPUTERNAME"

    $ST = Find-StRoot
    if (-not $ST) {
        Section '1. 酒馆目录'
        Bad '没找到酒馆根目录（要有 server.js、config.yaml、data/）。请先装好并至少打开一次 SillyTavern；或在酒馆文件夹里打开 PowerShell。'
        return
    }
    Section '1. 酒馆目录'
    Info "酒馆目录：$ST"
    try {
        $pkg = Get-Content -LiteralPath (Join-Path $ST 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($pkg.version) { Info "酒馆本体版本：$($pkg.version)" }
    } catch { }

    $Root = Join-Path $HOME '.tavern-tools'
    $Repo = Join-Path $ST 'stmd-server'
    $Port = Get-ConfigPort $ST

    Section '2. 依赖（酒馆不自带，需要机器上有）'
    $nr = Try-Native 'node' @('-v')
    if ($nr.Code -eq 0 -and $nr.Text -match 'v?(\d+)') {
        $nm = [int]$Matches[1]
        if ($nm -ge 20) { Ok "Node $($nr.Text.Trim())（≥20）" }
        else { Bad "Node $($nr.Text.Trim()) 太低，需要 ≥20（酒馆 1.19.1 要求）" }
    } else {
        Bad '没有 Node 或 node -v 失败（需要 ≥20）'
    }
    $npmr = Try-Native 'npm' @('--version')
    if ($npmr.Code -eq 0) { Ok "npm $($npmr.Text.Trim())" } else { Warn '没找到 npm；酒馆启动时 npm install 会失败' }
    $gr = Try-Native 'git' @('--version')
    if ($gr.Code -eq 0) { Ok $gr.Text.Trim() } else { Bad '没有 git（拉源码 / 更新要用）' }
    if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
        $cr = Try-Native 'curl.exe' @('--version')
        if ($cr.Code -eq 0 -and $cr.Text) { Ok (($cr.Text -split "`n")[0].Trim()) }
    }

    $py = Find-PythonCandidate
    if (-not $py) {
        Bad '找不到可用的 Python 3（头像缩图 / 背景压缩 / 预模糊 / 去重会不可用）'
    } else {
        $vr = Try-Native $py @('--version')
        Ok "$($vr.Text.Trim())（$py）"
        $pil = Try-Native $py @('-c', 'import PIL; print(PIL.__version__)')
        if ($pil.Code -eq 0) { Ok "Pillow $($pil.Text.Trim())" }
        else { Bad 'Python 有了但 Pillow 没装 → 头像缩图 / 背景压缩 / 预模糊 / 去重会不可用' }
    }

    Section '3. 配置 / 关键路径'
    $spEnabled = $false
    $spFound = $false
    try {
        foreach ($line in (Get-Content -LiteralPath (Join-Path $ST 'config.yaml') -Encoding UTF8 -ErrorAction Stop)) {
            if ($line -match '^\s*enableServerPlugins\s*:\s*([^\s#]+)') {
                $spFound = $true
                $spEnabled = ($Matches[1].Trim().ToLower() -eq 'true')
            }
        }
    } catch { }
    if ($spFound -and $spEnabled) { Ok 'config.yaml 的 enableServerPlugins = true' }
    else { Bad 'config.yaml 的 enableServerPlugins 不是 true（插件不会被加载；重跑一键脚本会自动开启）' }
    Info "酒馆端口（config.yaml）：$Port"

    $missing = @()
    foreach ($rel in @('server.js', 'config.yaml', 'data', 'public\index.html', 'public\script.js', 'public\scripts\backgrounds.js')) {
        if (-not (Test-Path -LiteralPath (Join-Path $ST $rel))) { $missing += $rel }
    }
    if ($missing.Count -eq 0) { Ok '酒馆关键文件和补丁目标都在（server.js / data / config.yaml / public 三个目标）' }
    else { Bad "缺少酒馆关键文件或目录：$($missing -join ', ')" }

    if (Test-Path -LiteralPath (Join-Path $ST 'node_modules') -PathType Container) { Ok '酒馆 node_modules 已存在' }
    else { Warn '没看到 node_modules；start.bat 首次启动会 npm install，会比较久' }

    if (Test-Path -LiteralPath (Join-Path $ST 'plugins\tavern-tools\index.mjs')) { Ok '插件桩 tavern-tools 已安装' }
    else { Bad '缺少 tavern-tools 插件桩（plugins\tavern-tools\index.mjs）→ 测试中整块不可用' }
    if (Test-Path -LiteralPath (Join-Path $Root 'services\plugins\tavern-tools\avatar\index.mjs')) { Ok '头像优化模块已内置在 tavern-tools 主插件' }
    else { Bad '主插件缺少内置头像优化模块（services\plugins\tavern-tools\avatar）→ 角色卡头像优化不可用' }
    if (Test-Path -LiteralPath (Join-Path $ST 'plugins\tavern-avatar')) { Warn '发现旧独立 tavern-avatar 插件残留；重跑最新一键安装器会备份并迁移它，否则会与内置模块重复' }
    if (Test-Path -LiteralPath (Join-Path $ST 'public\avatar-display')) { Ok 'public\avatar-display 链接/目录可用' }
    else { Warn 'public\avatar-display 不存在 → 角色卡头像优化可能异常或不可用' }

    $frontDirs = @(Get-ChildItem -Path (Join-Path $ST 'data\*\extensions\ST-Model-Display'), (Join-Path $ST 'public\scripts\extensions\third-party\ST-Model-Display') -Directory -ErrorAction SilentlyContinue | Select-Object -ExpandProperty FullName -Unique)
    if ($frontDirs.Count -eq 0) {
        Bad '没找到前端扩展「小美化集」：data\<用户>\extensions\ST-Model-Display 或 public\scripts\extensions\third-party\ST-Model-Display'
    } else {
        foreach ($fd in $frontDirs) {
            $fv = $null
            try { $fv = (Get-Content -LiteralPath (Join-Path $fd 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version } catch { }
            if ((Test-Path -LiteralPath (Join-Path $fd 'bundle.js')) -and (Test-Path -LiteralPath (Join-Path $fd 'style.css'))) { Ok "前端小美化集 $fv：$fd" }
            else { Warn "前端扩展目录存在但缺 bundle.js / style.css：$fd" }
        }
    }

    $rver = ''
    if (Test-Path -LiteralPath (Join-Path $Root 'VERSION')) {
        $rver = (Get-Content -LiteralPath (Join-Path $Root 'VERSION') -Raw -Encoding UTF8).Trim()
        Ok "后端程序目录存在：$Root（VERSION $rver）"
    } else { Bad "后端程序目录不存在或没有 VERSION：$Root" }
    $missingRoot = @()
    foreach ($rel in @('services\plugins\tavern-tools\index.mjs', 'services\bg-shrink.py', 'services\maintenance-api.py', 'services\tt-blur.py', 'services\plugins\tavern-tools\materialize.mjs')) {
        if (-not (Test-Path -LiteralPath (Join-Path $Root $rel))) { $missingRoot += $rel }
    }
    if ($missingRoot.Count -eq 0) { Ok '后端关键文件齐全' }
    elseif (Test-Path -LiteralPath (Join-Path $Root 'VERSION')) { Bad "后端程序目录缺文件：$($missingRoot -join ', ')" }

    if (Test-Path -LiteralPath (Join-Path $Repo '.git')) {
        $rrepo = ''
        if (Test-Path -LiteralPath (Join-Path $Repo 'VERSION')) { $rrepo = (Get-Content -LiteralPath (Join-Path $Repo 'VERSION') -Raw -Encoding UTF8).Trim() }
        if ($rrepo -and (Test-Path -LiteralPath (Join-Path $Repo 'install.mjs'))) {
            Ok "后端源码仓库：$Repo（VERSION $rrepo）"
            if ($rver -and $rver -ne $rrepo) { Warn "已装后端版本 $rver 与源码 VERSION $rrepo 不一致 → 重跑一键脚本" }
        } else {
            Bad '后端源码仓库不完整（有 .git 但缺少 VERSION 或 install.mjs，通常是首次拉取中断）；重跑最新一键脚本会自动备份旧目录并重新克隆'
        }
    } elseif (Test-Path -LiteralPath $Repo) {
        Warn "后端源码目录存在但不是 git 仓库：$Repo（更新会卡住）"
    } else {
        Warn "没找到后端源码仓库：$Repo（缺 stmd-server 时一键脚本会自动 clone）"
    }

    try {
        $drive = Get-PSDrive -Name (Get-Item -LiteralPath $ST).PSDrive.Name -ErrorAction Stop
        if ($null -ne $drive.Free) {
            $freeMB = [math]::Round($drive.Free / 1MB, 0)
            if ($freeMB -lt 200) { Warn "磁盘剩余 $freeMB MB，偏少" }
            else { Ok "磁盘剩余 $freeMB MB" }
        }
    } catch { }

    $mat = Join-Path $Root 'services\plugins\tavern-tools\materialize.mjs'
    if (Test-Path -LiteralPath $mat) {
        $mr = Try-Native 'node' @($mat, '--patches', 'status', '--json', '--root', $Root, '--st', $ST)
        if ($mr.Code -eq 0 -and $mr.Text) {
            try {
                $mj = $mr.Text | ConvertFrom-Json
                $counts = @{}
                foreach ($f in @($mj.files)) {
                    $state = [string]$f.state
                    if ($counts.ContainsKey($state)) { $counts[$state]++ } else { $counts[$state] = 1 }
                }
                $stateStr = ($counts.Keys | ForEach-Object { "$_=$($counts[$_])" }) -join ' '
                $gateOk = ($mj.gate -and $mj.gate.ok -eq $true)
                if ($gateOk) { Ok "物化补丁状态：gate=OK · $stateStr · 酒馆 $($mj.stVersion)" }
                else { Warn "物化补丁状态：gate=BLOCKED · $stateStr · 酒馆 $($mj.stVersion)（升级/补丁可能冲突）" }
            } catch { Warn '物化补丁状态输出无法解析' }
        } else {
            Warn '读不到物化补丁状态（materialize.mjs 没返回 JSON）'
        }
    } elseif (Test-Path -LiteralPath (Join-Path $Root 'VERSION')) {
        Warn '找不到物化工具（materialize.mjs），无法检查补丁目标状态'
    }

    Section '4. 服务 / 后端能力'
    $rootCode = 0
    try {
        $resp = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$Port/" -TimeoutSec 5 -ErrorAction Stop
        $rootCode = [int]$resp.StatusCode
    } catch {
        try { if ($_.Exception.Response) { $rootCode = [int]$_.Exception.Response.StatusCode } } catch { }
    }
    if ($rootCode -ge 200 -and $rootCode -lt 400) { Ok "酒馆 Web 有响应（HTTP $rootCode）" }
    elseif ($rootCode -ge 400 -and $rootCode -lt 500) { Ok "酒馆 Web 有响应（HTTP $rootCode，可能需要登录）" }
    else { Bad "本机酒馆端口 $Port 没有响应（HTTP $rootCode）：酒馆没在运行、端口改了、或有登录/反代问题" }

    try {
        $sj = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/plugins/tavern-tools/status" -TimeoutSec 12 -ErrorAction Stop
        $caps = $sj.capabilities
        if (-not $caps) {
            Warn '状态接口返回 200，但没有 capabilities'
        } else {
            $props = @($caps.PSObject.Properties)
            $core = @('dedupe', 'avatar', 'bgShrink', 'personaAvatar')
            $good = 0
            $coreBad = 0
            $otherBad = @()
            foreach ($prop in $props) {
                $v = $prop.Value
                if ($v.available -eq $true) { $good++; continue }
                $label = if ($v.label) { [string]$v.label } else { $prop.Name }
                $reason = if ($v.reason) { [string]$v.reason } else { '没有返回原因（可能缺组件）' }
                if ($core -contains $prop.Name) { $coreBad++; Bad "$label 不可用 —— $reason" }
                else { $otherBad += "$label（$reason）" }
            }
            Info "后端上报能力：$good/$($props.Count) 项可用"
            if ($otherBad.Count -gt 0) { Info ("其他不可用能力（可能是手动模式/权限限制）：" + ($otherBad -join '；')) }
            if ($coreBad -eq 0) { Ok '图像 / 去重相关四项能力都可用' }
            if ($caps.avatar -and $caps.avatar.available -eq $true -and $caps.avatar.linked -eq $false) {
                Warn '角色卡头像优化的符号链接没建好：public\avatar-display 缺失'
            }
        }
    } catch {
        $statusCode = 0
        try { if ($_.Exception.Response) { $statusCode = [int]$_.Exception.Response.StatusCode } } catch { }
        if ($statusCode -eq 403) { Info '后端状态接口返回 403（可能需要登录）。请登录酒馆，在「测试中」面板看哪些功能是「后端不可用」。' }
        else { Warn "读不到后端能力状态（HTTP $statusCode）。请到「测试中」面板查看红色标记。" }
    }
}

try { Invoke-Doctor } catch {
    $script:Fails++
    Say ''
    Say '============= 体检脚本自己出错了 ============='
    Say "原因：$($_.Exception.Message)"
    Say "位置：$($_.InvocationInfo.PositionMessage.Trim())"
    Say '请把这一屏截图发给发布者。'
}

Say ''
Say '================ 结论 ================'
if ($script:Fails -eq 0) {
    Say '没有发现会卡住安装 / 功能的问题。'
} else {
    Say "发现 $($script:Fails) 个问题（[X]），$($script:Warns) 个提醒（[!]）。"
}
if ($script:Fails -gt 0) { Say '可以先重跑一键安装脚本；不行请把这一屏（或报告文件）截图发给发布者。' }
else { Say '如果面板仍有功能显示「后端不可用」，把上面能力列表那一屏一起发给发布者。' }

$reportPath = Join-Path $HOME 'tavern-health-report.txt'
Say "报告文件：$reportPath"
try {
    [IO.File]::WriteAllText($reportPath, (($script:Out -join "`r`n") + "`r`n"), (New-Object System.Text.UTF8Encoding($true)))
} catch {
    Write-Host "写报告文件失败：$($_.Exception.Message)"
}
if (Test-Path -LiteralPath (Join-Path $HOME 'Desktop') -PathType Container) {
    try {
        Copy-Item -LiteralPath $reportPath -Destination (Join-Path $HOME 'Desktop\tavern-health-report.txt') -Force -ErrorAction Stop
        Write-Host '已另存到：桌面\tavern-health-report.txt'
    } catch { }
}
