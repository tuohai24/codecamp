# CodeCamp 一键安装 / 管理（Windows PowerShell）
#
#   在项目目录里：
#     .\install.ps1                打开管理菜单（安装 / 升级 / 修复 / 卸载都在这里）
#     .\install.ps1 install        跳过菜单，直接安装并启动
#     .\install.ps1 update         更新到最新版（自动备份数据）
#     .\install.ps1 repair         修复安装（体检 + 重启自检）
#     .\install.ps1 uninstall      卸载（保留数据）
#     .\install.ps1 status
#
#   远程一键安装（PowerShell，一条命令）：
#     irm https://raw.githubusercontent.com/tuohai24/codecamp/main/install.ps1 | iex
#   远程一键更新：
#     & ([scriptblock]::Create((irm https://raw.githubusercontent.com/tuohai24/codecamp/main/install.ps1))) update
#
#   缺少 Node.js 时会询问是否自动下载一份（只装在 %USERPROFILE%\.codecamp\node，不动系统环境）：
#     .\install.ps1 --yes           无人值守，缺依赖直接装
#     .\install.ps1 --no-install    只检查不安装，缺依赖就报错退出
#   没有 git 时会自动改用源码压缩包下载，不强制安装 git。
#
#   如果 PowerShell 拦截脚本执行，先运行：
#     Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass

$ErrorActionPreference = 'Stop'

# 让 Node 的 UTF-8 输出在管道里也能正确显示
try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}

$repo = if ($env:CODECAMP_REPO) { $env:CODECAMP_REPO } else { 'https://github.com/tuohai24/codecamp' }
$branch = if ($env:CODECAMP_BRANCH) { $env:CODECAMP_BRANCH } else { 'main' }
$target = if ($env:CODECAMP_DIR) { $env:CODECAMP_DIR } else { Join-Path $HOME 'codecamp' }
$nodeHome = if ($env:CODECAMP_NODE_HOME) { $env:CODECAMP_NODE_HOME } else { Join-Path $HOME '.codecamp\node' }
$minMajor = 22
$minMinor = 5

$autoYes = $false
$noInstall = $false
$oldVer = ''
if ($env:CODECAMP_AUTO_INSTALL -eq '1') { $autoYes = $true }

# 「在终端里直接运行脚本、且一个参数都没带」→ 进管理菜单。
# 用 irm | iex 运行（拿不到 $PSScriptRoot）时保持一键安装行为。
$bareMenu = ($args.Count -eq 0) -and $PSScriptRoot -and [Environment]::UserInteractive

# ---------- 解析本脚本自己的参数，其余原样交给 scripts/setup.js ----------
$passArgs = @()
foreach ($raw in $args) {
  $a = [string]$raw
  if ($a -match '^(-y|--yes|-Yes)$') {
    $autoYes = $true
    $passArgs += '--yes'
  } elseif ($a -match '^(--no-install|--no-deps)$') {
    $noInstall = $true
  } elseif ($a -match '^(-h|--help|-\?)$') {
    Write-Host '用法：.\install.ps1 [命令] [选项]'
    Write-Host '  命令：menu（菜单）| install（默认）| update | repair | uninstall | start | stop | restart | status | logs | passwd | service'
    Write-Host '  本脚本选项：--yes 缺依赖自动安装；--no-install 只检查不安装'
    Write-Host '  其它选项原样传给 setup.js：--port N  --host H  --foreground  --service  --purge  --no-start  --force  --tarball  --code'
    exit 0
  } else {
    $passArgs += $a
  }
}

# update 时要先停服务、备份数据库再换代码，不能在这里提前 pull
$wantsUpdate = $passArgs -contains 'update'
$wantsMenu = $passArgs -contains 'menu'

# ---------- 小工具 ----------
function Test-VersionOk([string]$ver) {
  if ([string]::IsNullOrWhiteSpace($ver)) { return $false }
  $p = $ver.Split('.')
  $maj = 0
  $min = 0
  if (-not [int]::TryParse($p[0], [ref]$maj)) { return $false }
  if ($p.Length -gt 1) { [void][int]::TryParse($p[1], [ref]$min) }
  if ($maj -gt $minMajor) { return $true }
  if ($maj -eq $minMajor -and $min -ge $minMinor) { return $true }
  return $false
}

function Resolve-Node {
  $cands = @()
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $cands += $cmd.Source }
  $priv = Join-Path $nodeHome 'node.exe'
  if (Test-Path $priv) { $cands += $priv }
  foreach ($c in $cands) {
    $v = ''
    try { $v = ((& $c -p 'process.versions.node') -as [string]) } catch { $v = '' }
    $v = "$v".Trim()
    if (Test-VersionOk $v) { return [pscustomobject]@{ Exe = $c; Version = $v } }
    if ($v) { $script:oldVer = $v }
  }
  return $null
}

function Get-Remote([string]$url, [string]$out) {
  try {
    Invoke-WebRequest -Uri $url -OutFile $out -UseBasicParsing -TimeoutSec 90
    return $true
  } catch {
    return $false
  }
}

function Confirm-Action([string]$question) {
  if ($noInstall) { return $false }
  if ($autoYes) {
    Write-Host "  $question 自动继续（--yes）"
    return $true
  }
  $ans = ''
  try {
    $ans = Read-Host "  $question [Y/n]"
  } catch {
    Write-Host "  $question 非交互模式，自动继续"
    return $true
  }
  if ([string]::IsNullOrWhiteSpace($ans)) { return $true }
  return ($ans -match '^(y|yes)$')
}

# ---------- 安全校验：任何递归删除之前都要过这一关 ----------
function Test-IsAdmin {
  try {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal -ArgumentList $id
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch {
    return $false
  }
}

# 以管理员运行时给 5 秒反悔时间（Ctrl-C 可取消，不直接退出以免破坏 CI 用法）
function Show-RootWarning {
  if ($env:CODECAMP_ALLOW_ROOT -eq '1') { return }
  if (-not (Test-IsAdmin)) { return }
  Write-Host ''
  Write-Host '================================================================' -ForegroundColor Yellow
  Write-Host '  警告：正在以管理员身份运行 CodeCamp 安装脚本' -ForegroundColor Yellow
  Write-Host '  · 服务会以管理员权限运行，任何 Web 漏洞都可能变成整机权限' -ForegroundColor Yellow
  Write-Host '  · 建议用普通用户运行；CI / 容器里确实需要管理员时，' -ForegroundColor Yellow
  Write-Host '    先设置 $env:CODECAMP_ALLOW_ROOT=1 可跳过本等待' -ForegroundColor Yellow
  Write-Host '  · 不要把服务直接暴露到公网，除非已经修改了默认密码' -ForegroundColor Yellow
  Write-Host '  5 秒内按 Ctrl-C 可以取消，否则继续…' -ForegroundColor Yellow
  Write-Host '================================================================' -ForegroundColor Yellow
  Write-Host ''
  for ($i = 5; $i -ge 1; $i--) {
    Write-Host "  $i 秒后继续（Ctrl-C 取消）…"
    Start-Sleep -Seconds 1
  }
  Write-Host ''
}

# 规范化成绝对路径；盘符根（C:\）统一成 C: 便于比较
function Get-NormalizedPath([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) { return '' }
  $p = $Path.Trim()
  if ($p -match '^[A-Za-z]:\\?$') { return $p.Substring(0, 2) }
  try {
    return ([IO.Path]::GetFullPath($p)).TrimEnd('\')
  } catch {
    return $p.TrimEnd('\')
  }
}

function Get-PathDepth([string]$Path) {
  $full = Get-NormalizedPath $Path
  if ([string]::IsNullOrEmpty($full)) { return 0 }
  $parts = @($full.Split('\') | Where-Object { $_ -ne '' })
  if ($parts.Count -gt 0 -and $parts[0] -match '^[A-Za-z]:$') {
    return ($parts.Count - 1)
  }
  return $parts.Count
}

# 返回 $true 表示「绝对不许删」：盘符根、Program Files、用户主目录
function Test-ForbiddenRemovePath([string]$Path) {
  $full = Get-NormalizedPath $Path
  if ([string]::IsNullOrEmpty($full)) { return $true }
  if ($full -ieq 'C:') { return $true }
  if ($full -ieq 'C:\Program Files') { return $true }
  if ($full -ieq 'C:\Program Files (x86)') { return $true }
  $homeFull = Get-NormalizedPath $HOME
  if ($homeFull -and ($full -ieq $homeFull)) { return $true }
  return $false
}

function Test-CanRemoveNodeHome([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path)) {
    Write-Host '  [拒绝] 自动安装的 Node 目录路径为空（CODECAMP_NODE_HOME / HOME 可能没有设置），不会删除。' -ForegroundColor Red
    return $false
  }
  $full = Get-NormalizedPath $Path
  if (Test-ForbiddenRemovePath $full) {
    Write-Host "  [拒绝] $full 指向系统目录或用户主目录，不会删除。" -ForegroundColor Red
    return $false
  }
  $depth = Get-PathDepth $full
  if ($depth -lt 3) {
    Write-Host "  [拒绝] $full 路径太浅（深度 $depth < 3），不会删除。" -ForegroundColor Red
    return $false
  }
  if (-not (Test-Path -LiteralPath $full -PathType Container)) {
    Write-Host "  [拒绝] $full 不存在，不做删除。" -ForegroundColor Red
    return $false
  }
  if (-not (Test-Path -LiteralPath (Join-Path $full 'node.exe'))) {
    Write-Host "  [拒绝] $full 里没有 node.exe，不像是自动安装的 Node，不会删除。" -ForegroundColor Red
    return $false
  }
  return $true
}

function Test-CanRemoveTarget([string]$Path, [switch]$AllowEmpty) {
  if ([string]::IsNullOrWhiteSpace($Path)) {
    Write-Host '  [拒绝] 安装目录路径为空，不会删除。' -ForegroundColor Red
    return $false
  }
  $full = Get-NormalizedPath $Path
  if (Test-ForbiddenRemovePath $full) {
    Write-Host "  [拒绝] $full 是系统目录或用户主目录，不会删除。" -ForegroundColor Red
    return $false
  }
  $depth = Get-PathDepth $full
  if ($depth -lt 2) {
    Write-Host "  [拒绝] $full 路径太浅（深度 $depth < 2），不会删除。" -ForegroundColor Red
    return $false
  }
  if (-not (Test-Path -LiteralPath $full -PathType Container)) {
    Write-Host "  [拒绝] $full 不存在，不做删除。" -ForegroundColor Red
    return $false
  }
  if ($AllowEmpty) {
    $items = @(Get-ChildItem -LiteralPath $full -Force -ErrorAction SilentlyContinue)
    if ($items.Count -eq 0) { return $true }
  }
  if (-not (Test-Path -LiteralPath (Join-Path $full 'package.json')) -and -not (Test-Path -LiteralPath (Join-Path $full '.git'))) {
    Write-Host "  [拒绝] $full 里既没有 package.json 也没有 .git，不像是 CodeCamp 安装目录，不会删除。" -ForegroundColor Red
    return $false
  }
  return $true
}

function Get-NodeDistVersion {
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('cc-idx-' + [guid]::NewGuid().ToString('N') + '.json')
  foreach ($url in @('https://nodejs.org/dist/index.json', 'https://npmmirror.com/mirrors/node/index.json')) {
    if (Get-Remote $url $tmp) {
      $txt = Get-Content -LiteralPath $tmp -Raw
      $m = [regex]::Match($txt, '"version":"(v22\.[0-9][0-9.]*)"')
      Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
      if ($m.Success) { return $m.Groups[1].Value }
    }
  }
  Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  return $null
}

function Install-Node {
  Write-Host ''
  Write-Host "准备下载 Node.js 22.x（只放到 $nodeHome，不影响系统里已有的 Node）"
  $ver = Get-NodeDistVersion
  if (-not $ver) {
    Write-Host '  取不到 Node.js 版本列表（可能是网络受限），请手动安装：https://nodejs.org/zh-cn/download' -ForegroundColor Yellow
    return $false
  }
  $arch = 'x64'
  if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { $arch = 'arm64' }
  $file = "node-$ver-win-$arch.zip"
  Write-Host "  版本 $ver（win-$arch）"

  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('cc-node-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp -Force | Out-Null
  $zip = Join-Path $tmp $file
  $okDownload = $false
  foreach ($url in @("https://nodejs.org/dist/$ver/$file", "https://npmmirror.com/mirrors/node/$ver/$file")) {
    if (Get-Remote $url $zip) { $okDownload = $true; break }
    Write-Host '  下载失败，换下一个源…' -ForegroundColor Yellow
  }
  if (-not $okDownload) {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "  下载 $file 失败，请手动安装 Node.js 后重试。" -ForegroundColor Yellow
    return $false
  }

  try {
    Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force
  } catch {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host '  解压失败，请手动安装 Node.js。' -ForegroundColor Yellow
    return $false
  }
  $src = Get-ChildItem -LiteralPath $tmp -Directory | Select-Object -First 1
  if (-not $src -or -not (Test-Path (Join-Path $src.FullName 'node.exe'))) {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host '  解压后没有找到 node.exe，请手动安装 Node.js。' -ForegroundColor Yellow
    return $false
  }

  if (Test-Path -LiteralPath $nodeHome) {
    $items = @(Get-ChildItem -LiteralPath $nodeHome -Force -ErrorAction SilentlyContinue)
    if ($items.Count -gt 0) {
      if (-not (Test-CanRemoveNodeHome $nodeHome)) {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
        Write-Host '  为安全起见不覆盖 / 不删除现有目录，请手动清理或换目录：$env:CODECAMP_NODE_HOME' -ForegroundColor Yellow
        return $false
      }
      try {
        Remove-Item -LiteralPath $nodeHome -Recurse -Force
      } catch {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
        Write-Host "  删除 $nodeHome 失败：$($_.Exception.Message)" -ForegroundColor Red
        return $false
      }
    } else {
      # 空目录：非递归删除，删不掉任何内容
      try { Remove-Item -LiteralPath $nodeHome -Force } catch {}
    }
  }
  New-Item -ItemType Directory -Path $nodeHome -Force | Out-Null
  Copy-Item -Path (Join-Path $src.FullName '*') -Destination $nodeHome -Recurse -Force
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue

  $exe = Join-Path $nodeHome 'node.exe'
  $v = ''
  try { $v = ((& $exe -p 'process.versions.node') -as [string]) } catch { $v = '' }
  $v = "$v".Trim()
  if (-not (Test-VersionOk $v)) {
    Write-Host "  安装后自检没通过（$v），请手动安装 Node.js。" -ForegroundColor Yellow
    return $false
  }
  Write-Host "  [ok] Node.js v$v 已就绪：$exe" -ForegroundColor Green
  Write-Host '  以后想在任意终端直接敲 node，可执行：'
  Write-Host "      setx PATH `"$nodeHome;%PATH%`""
  return $true
}

function Get-SourceZip {
  $slug = $repo -replace '^https://github\.com/', '' -replace '\.git$', '' -replace '/$', ''
  $url = if ($env:CODECAMP_ZIP) { $env:CODECAMP_ZIP } else { "https://codeload.github.com/$slug/zip/refs/heads/$branch" }
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('cc-src-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp -Force | Out-Null
  $zip = Join-Path $tmp 'src.zip'
  Write-Host "正在下载源码包 $url"
  if (-not (Get-Remote $url $zip)) {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host '源码包下载失败，请检查网络后重试，或手动 git clone 后运行本脚本。' -ForegroundColor Red
    exit 1
  }
  Expand-Archive -LiteralPath $zip -DestinationPath $tmp -Force
  $src = Get-ChildItem -LiteralPath $tmp -Directory | Select-Object -First 1
  if (-not $src -or -not (Test-Path (Join-Path $src.FullName 'server.js'))) {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host '源码包解压后没有找到 server.js，请手动下载安装。' -ForegroundColor Red
    exit 1
  }
  if (Test-Path -LiteralPath $target) {
    $items = @(Get-ChildItem -LiteralPath $target -Force -ErrorAction SilentlyContinue)
    $isEmpty = ($items.Count -eq 0)
    $gitOnly = ($items.Count -eq 1 -and (Test-Path -LiteralPath (Join-Path $target '.git')))
    if ($isEmpty -or $gitOnly) {
      if (-not (Test-CanRemoveTarget $target -AllowEmpty)) {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
        Write-Host "  为安全起见不删除 $target，请手动检查后重试。" -ForegroundColor Red
        exit 1
      }
      try {
        if ($isEmpty) { Remove-Item -LiteralPath $target -Force }
        else { Remove-Item -LiteralPath $target -Recurse -Force }
      } catch {
        Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
        Write-Host "  删除 $target 失败：$($_.Exception.Message)" -ForegroundColor Red
        exit 1
      }
    }
  }
  if (Test-Path $target) {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "目录 $target 已存在且不是 CodeCamp，请用 `$env:CODECAMP_DIR 指定安装位置。" -ForegroundColor Red
    exit 1
  }
  $parent = Split-Path $target -Parent
  if ($parent -and -not (Test-Path $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
  Move-Item -LiteralPath $src.FullName -Destination $target
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  Write-Host "已解压到 $target"
  return $target
}

# 以管理员身份运行时给出醒目提醒（5 秒内可 Ctrl-C 取消，不直接退出）
Show-RootWarning

# ---------- 找到 / 补上项目代码 ----------
$root = $PSScriptRoot
$deferUpdate = $false
if (-not $root) { $root = (Get-Location).Path }

if (-not (Test-Path (Join-Path $root 'server.js'))) {
  $git = Get-Command git -ErrorAction SilentlyContinue
  # 更新：目标目录已有完整安装就交给 update 流程，不管有没有 .git
  if ($wantsUpdate -and (Test-Path (Join-Path $target 'server.js'))) {
    Write-Host "检测到已有安装目录 $target，交给更新流程（会先备份数据库）…"
    $root = $target
  } elseif (Test-Path (Join-Path $target '.git')) {
    # 不在这里直接 git pull：正在运行的实例可能正读着代码文件。
    # 交给 setup.js update 走「停服 → 备份数据库 → 拉代码 → 重启」。
    $root = $target
    if (Test-Path -LiteralPath (Join-Path $root 'scripts\setup.js')) {
      Write-Host "检测到已有安装目录 $target，交给更新流程（停服 → 备份数据库 → 拉代码 → 重启）…"
      # 本次就是要 update 时不用提前跑一遍，最后的调用会执行它
      if (-not $wantsUpdate) { $deferUpdate = $true }
    } else {
      Write-Host "检测到已有安装目录 $target，但缺少 scripts\setup.js，无法自动更新。" -ForegroundColor Yellow
      Write-Host "  请手动更新：git -C `"$target`" pull --ff-only，或重新运行 .\install.ps1 update"
    }
  } elseif ($git) {
    Write-Host "正在下载 CodeCamp 到 $target …"
    & git clone --depth 1 $repo $target
    if ($LASTEXITCODE -ne 0) {
      Write-Host '  git clone 没有成功，改用源码压缩包（无需 git）…' -ForegroundColor Yellow
      $root = Get-SourceZip
    } else {
      $root = $target
    }
  } else {
    Write-Host '没有检测到 git，改用源码压缩包下载（无需 git）…'
    $root = Get-SourceZip
  }
}

if ((-not (Test-Path (Join-Path $root 'server.js'))) -and (-not $deferUpdate) -and (-not $wantsUpdate)) {
  Write-Host "安装目录不完整（缺少 server.js）：$root" -ForegroundColor Red
  exit 1
}

# ---------- 检查 / 安装 Node.js ----------
Write-Host 'CodeCamp 运行环境检查'
Write-Host '----------------------------------------'

$node = Resolve-Node
if (-not $node) {
  Write-Host ''
  if ($oldVer) {
    Write-Host "检测到 Node.js v$oldVer，CodeCamp 需要 $minMajor.$minMinor 或更高。" -ForegroundColor Yellow
  } else {
    Write-Host "没有检测到 Node.js，CodeCamp 需要 $minMajor.$minMinor 或更高（使用内置 node:sqlite）。" -ForegroundColor Yellow
  }

  if ($noInstall) {
    Write-Host ''
    Write-Host '已按 --no-install 跳过自动安装。手动安装方式：'
    Write-Host '  - 官方安装包：https://nodejs.org/zh-cn/download'
    Write-Host '  - 或用 winget：winget install OpenJS.NodeJS.LTS'
    exit 1
  }

  if (-not (Confirm-Action "现在自动下载安装一份 Node.js？（只装在 $nodeHome，不动系统已有版本）")) {
    Write-Host ''
    Write-Host '已取消。手动装好后重新运行 .\install.ps1 即可：https://nodejs.org/zh-cn/download'
    exit 1
  }

  if (-not (Install-Node)) {
    Write-Host ''
    Write-Host '自动安装没有成功。可以手动安装 Node.js 22 后重试：https://nodejs.org/zh-cn/download' -ForegroundColor Red
    exit 1
  }

  $node = Resolve-Node
  if (-not $node) {
    Write-Host '安装后仍然找不到可用的 Node.js，请手动安装。' -ForegroundColor Red
    exit 1
  }
}

Write-Host "  Node.js v$($node.Version)（$($node.Exe)）"

# 不带命令时：终端里直接运行 → 菜单；irm | iex、带参数、非交互 → 直接安装
$knownCommands = @('menu', 'install', 'update', 'repair', 'uninstall', 'start', 'stop', 'restart', 'status', 'logs', 'passwd', 'service', 'help')
$hasCmd = $false
foreach ($a in $passArgs) {
  if ($knownCommands -contains $a) { $hasCmd = $true; break }
}
if (-not $hasCmd) {
  if ($bareMenu) { $passArgs = @('menu') + $passArgs; $wantsMenu = $true }
  else { $passArgs = @('install') + $passArgs }
}

Write-Host "安装目录：$root"

# setup.js：优先使用安装目录里已有的那一份，绝不用远端文件覆盖本地。
# 只有安装目录里缺失时才下载到临时文件；下载后打印 sha256，设置 CODECAMP_SETUP_SHA256 时校验。
$setupPath = Join-Path $root 'scripts\setup.js'
if (Test-Path -LiteralPath $setupPath) {
  Write-Host '使用安装目录里的 scripts\setup.js（不会用远端文件覆盖）'
  $localText = ''
  try { $localText = Get-Content -LiteralPath $setupPath -Raw -Encoding UTF8 } catch {}
  if ($localText -notmatch 'function cmdUpdate') {
    Write-Host '  [注意] 这份 setup.js 版本较旧（没有 update 命令），建议重新下载完整源码包覆盖安装目录。' -ForegroundColor Yellow
  }
} else {
  Write-Host '安装目录里没有 scripts\setup.js，尝试下载到临时文件…'
  $slug = $repo -replace '^https://github\.com/', '' -replace '\.git$', '' -replace '/$', ''
  $tmpSetup = Join-Path ([IO.Path]::GetTempPath()) ('cc-setup-' + [guid]::NewGuid().ToString('N') + '.js')
  $downloaded = $false
  foreach ($raw in @(
      "https://raw.githubusercontent.com/$slug/$branch/scripts/setup.js",
      "https://fastly.jsdelivr.net/gh/$slug@$branch/scripts/setup.js",
      "https://cdn.jsdelivr.net/gh/$slug@$branch/scripts/setup.js"
    )) {
    if (-not (Get-Remote $raw $tmpSetup)) { continue }
    $text = ''
    try { $text = Get-Content -LiteralPath $tmpSetup -Raw -Encoding UTF8 } catch {}
    if ($text -notmatch 'function cmdUpdate') { continue }
    $downloaded = $true
    break
  }

  # 镜像拿不到单文件（大仓库会被 jsDelivr 拒绝）就下源码包，只取 scripts/setup.js
  if (-not $downloaded) {
    $tmpZip = Join-Path ([IO.Path]::GetTempPath()) ('cc-setupzip-' + [guid]::NewGuid().ToString('N') + '.zip')
    $tmpExp = Join-Path ([IO.Path]::GetTempPath()) ('cc-setupzip-' + [guid]::NewGuid().ToString('N'))
    $zipUrl = if ($env:CODECAMP_ZIP) { $env:CODECAMP_ZIP } else { "https://codeload.github.com/$slug/zip/refs/heads/$branch" }
    if (Get-Remote $zipUrl $tmpZip) {
      try {
        Expand-Archive -LiteralPath $tmpZip -DestinationPath $tmpExp -Force
        $cand = Get-ChildItem -LiteralPath $tmpExp -Recurse -Filter 'setup.js' -ErrorAction SilentlyContinue |
          Where-Object { $_.Directory.Name -eq 'scripts' } | Select-Object -First 1
        if ($cand) {
          $text = Get-Content -LiteralPath $cand.FullName -Raw -Encoding UTF8
          if ($text -match 'function cmdUpdate') {
            Copy-Item -LiteralPath $cand.FullName -Destination $tmpSetup -Force
            $downloaded = $true
          }
        }
      } catch {}
    }
    Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $tmpExp -Recurse -Force -ErrorAction SilentlyContinue
  }

  if (-not $downloaded) {
    Write-Host '无法准备 scripts\setup.js，安装无法继续。请重新下载完整源码包后重试。' -ForegroundColor Red
    exit 1
  }

  $hash = ''
  try { $hash = (Get-FileHash -LiteralPath $tmpSetup -Algorithm SHA256).Hash.ToLower() } catch { $hash = '' }
  if ($hash) {
    Write-Host "  scripts/setup.js sha256：$hash"
  } else {
    Write-Host '  （Get-FileHash 不可用，无法显示 sha256）' -ForegroundColor Yellow
  }
  $shaWant = [string]$env:CODECAMP_SETUP_SHA256
  if ($shaWant) {
    $want = $shaWant.Trim().ToLower()
    if (-not $hash) {
      Write-Host '  已设置 CODECAMP_SETUP_SHA256，但无法计算 sha256，已中止。' -ForegroundColor Red
      exit 1
    }
    if ($want -ne $hash) {
      Write-Host '  scripts/setup.js 的 sha256 与 CODECAMP_SETUP_SHA256 不一致，已中止。' -ForegroundColor Red
      Write-Host "    期望：$want"
      Write-Host "    实际：$hash"
      exit 1
    }
    Write-Host '  sha256 校验通过（与 CODECAMP_SETUP_SHA256 一致）'
  }
  $setupPath = $tmpSetup
}

# 已有 .git 的目录：不在这里直接 git pull，交给 setup.js update 走完整流程
if ($deferUpdate) {
  Write-Host ''
  Write-Host '检测到已有安装目录，先执行更新流程（停服 → 备份数据库 → 拉代码 → 重启）…'
  & $node.Exe $setupPath update
  if ($LASTEXITCODE -ne 0) {
    Write-Host '  更新没有成功，继续用当前代码启动。' -ForegroundColor Yellow
    Write-Host "  也可以稍后手动执行：& `"$($node.Exe)`" `"$setupPath`" update"
  } else {
    Write-Host '  更新流程结束。'
  }
}

if ((-not (Test-Path (Join-Path $root 'server.js'))) -and (-not $wantsUpdate)) {
  Write-Host "安装目录不完整（缺少 server.js）：$root" -ForegroundColor Red
  exit 1
}

# 极老的安装（没有 menu 命令）时，别卡在「未知命令」上，退回默认安装流程
if ($wantsMenu) {
  $nowText = ''
  try { $nowText = Get-Content -LiteralPath $setupPath -Raw -Encoding UTF8 } catch {}
  if ($nowText -notmatch 'function cmdMenu') {
    Write-Host ''
    Write-Host '当前这份安装脚本还不支持菜单，先升级一次就能用：.\install.ps1 update' -ForegroundColor Yellow
    Write-Host '本次按默认流程继续安装 / 启动。'
    $passArgs = @('install') + @($passArgs | Where-Object { $_ -ne 'menu' })
  }
}

& $node.Exe $setupPath @passArgs
exit $LASTEXITCODE
