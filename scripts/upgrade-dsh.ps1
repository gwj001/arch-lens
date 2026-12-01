<#
.SYNOPSIS
  Arch Lens 一键升级：把仓库的 DSH 编译期基线整体对齐到指定 DSH 版本。
  作用、用法见 scripts/scripts.md（upgrade-dsh）。

.DESCRIPTION
  DSH 每次升级都会重写插件兼容性判定：插件 package.json 里 @deepseek-ai/dsh*
  的 peer 范围一旦不覆盖运行中的 DSH，profile 启动会直接 disable 该插件行——
  表现就是「机器人图标在、一打开就报 active Service "archLens" is unavailable」。
  本脚本把「对齐版本 → 重装 → 重建 → 校验 → 挂载」这条链固化成一键动作：

    1. 解析目标 DSH 版本（参数 > 本地 harness checkout > npm dist-tag）；
    2. 同步 vendored typert-protocol 源码（跟随宿主源码重抄）；
    3. 重写五处清单 + vendored 包的 @deepseek-ai 版本，peer 改为 ^<目标版本>；
    4. 重命名 typert 生成器补丁并同步 pnpm-workspace.yaml；
    5. pnpm install / typecheck / build / test / peers check / check-contract；
    6. 重新挂载到 DSH web profile。

.PARAMETER DshVersion
  目标 DSH 版本，例如 0.2.2-alpha.3。缺省自动解析（优先本地 harness）。

.PARAMETER HarnessDir
  DSH 源码 checkout 目录。缺省依次尝试 $env:DSH_HARNESS_DIR、本仓库同级
  ..\..\deepseek-harness。找不到时版本改从 npm dist-tag 取，vendored 协议不重抄。

.PARAMETER ProfileDir
  DSH web profile 目录，缺省 $DSH_HOME/profiles/web（与 link-arch-lens.ps1 同规则）。

.PARAMETER SkipInstall / SkipBuild / SkipTests
  跳过对应步骤（例如只改版本号时 SkipInstall+SkipBuild）。

.PARAMETER NoLink
  跳过重新挂载 profile（junction 已就位、只想重建产物时用）。

.EXAMPLE
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\upgrade-dsh.ps1

.EXAMPLE
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\upgrade-dsh.ps1 -DshVersion 0.2.2-alpha.3 -SkipTests
#>
[CmdletBinding()]
param(
  [string]$DshVersion = '',
  [string]$HarnessDir = '',
  [string]$ProfileDir = '',
  [switch]$SkipInstall,
  [switch]$SkipBuild,
  [switch]$SkipTests,
  [switch]$NoLink
)

$ErrorActionPreference = 'Stop'

# 仓库根 = scripts 目录上级；脚本以自身位置为锚，不写死任何人本机地址。
$RepoRoot = Split-Path -Parent $PSScriptRoot
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-Step([string]$text) { Write-Host "`n==> $text" -ForegroundColor Cyan }
function Write-Ok([string]$text) { Write-Host "    OK  $text" -ForegroundColor Green }
function Write-Note([string]$text) { Write-Host "    ..  $text" -ForegroundColor DarkGray }

# ---------------------------------------------------------------------------
# 0. pnpm：本机 pnpm 与仓库 packageManager 固定版本不一致时，corepack 会直接
#    拒绝执行（"This project is configured to use ... of pnpm"）。11.x 支持
#    --pm-on-fail=ignore 绕过，先探测再决定是否带上该参数。
# ---------------------------------------------------------------------------
if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
  Write-Error '未找到 pnpm（README 环境要求：pnpm 11）'
}
$PnpmArgs = @()
& pnpm --pm-on-fail=ignore -v *> $null
if ($LASTEXITCODE -eq 0) { $PnpmArgs = @('--pm-on-fail=ignore') }
# 原生命令的 stderr 在 $ErrorActionPreference='Stop' 下会被当成终止错误，
# 而 pnpm 的正常警告（peer、store 等）也走 stderr —— 执行期间临时放宽。
function Invoke-Native([string]$FilePath, [string[]]$Arguments) {
  $previous = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    & $FilePath @Arguments 2>&1 | Out-Host
  } finally {
    $ErrorActionPreference = $previous
  }
  return $LASTEXITCODE
}
function Invoke-Pnpm([string[]]$Arguments) {
  $all = $PnpmArgs + $Arguments
  $code = Invoke-Native 'pnpm' $all
  if ($code -ne 0) { throw "pnpm $($Arguments -join ' ') 失败（exit $code）" }
}

# ---------------------------------------------------------------------------
# 1. 解析 harness 目录与目标版本
# ---------------------------------------------------------------------------
if ($HarnessDir -eq '') {
  if ($env:DSH_HARNESS_DIR) { $HarnessDir = $env:DSH_HARNESS_DIR }
  elseif (Test-Path -LiteralPath (Join-Path $RepoRoot '..\..\deepseek-harness\package.json')) {
    $HarnessDir = (Resolve-Path -LiteralPath (Join-Path $RepoRoot '..\..\deepseek-harness')).Path
  }
}
$HarnessUsable = $HarnessDir -ne '' -and (Test-Path -LiteralPath (Join-Path $HarnessDir 'package.json'))

Write-Step '解析目标 DSH 版本'
if ($DshVersion -eq '') {
  if ($HarnessUsable) {
    $DshVersion = (Get-Content -LiteralPath (Join-Path $HarnessDir 'package.json') -Raw -Encoding utf8 | ConvertFrom-Json).version
    Write-Note "来自本地 harness：$HarnessDir"
  } else {
    $tags = (npm view '@deepseek-ai/dsh-agent' dist-tags --json 2>$null | ConvertFrom-Json)
    $DshVersion = if ($tags.alpha) { $tags.alpha } elseif ($tags.next) { $tags.next } else { $tags.latest }
    Write-Note '来自 npm dist-tag（无本地 harness）'
  }
}
if ($DshVersion -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$') {
  Write-Error "目标 DSH 版本不合法：$DshVersion（需要语义化版本，如 0.2.2-alpha.3）"
}

# peer 范围取「整条 minor 线」而不是精确版本：DSH 0.2.x 内任何补丁/预发布升级都
# 不会触发插件行停用，升级宿主后连脚本都不用重跑；跨 minor（0.3）才需要重新对齐。
# 下界带 -0 让同线预发布（0.2.1-rc.2、0.2.2-alpha.3…）也算满足；上界带 -0 把
# 下一线的预发布（0.3.0-alpha.1）挡在外面。
$versionParts = $DshVersion -split '\.'
$peerLine = "$($versionParts[0]).$($versionParts[1])"
$peerNextMinor = "$($versionParts[0]).$([int]$versionParts[1] + 1).0"
$PeerRange = ">=$peerLine.0-0 <$peerNextMinor-0"

# 伴生版本：cordis / schemastery 与 DSH 同一条发布线，优先读 harness vendor。
function Resolve-VendorVersion([string]$packageName, [string]$vendorDir, [string]$distTag) {
  $manifest = Join-Path (Join-Path $HarnessDir "vendor\$vendorDir") 'package.json'
  if ($HarnessUsable -and (Test-Path -LiteralPath $manifest)) {
    return (Get-Content -LiteralPath $manifest -Raw -Encoding utf8 | ConvertFrom-Json).version
  }
  $tags = (npm view $packageName dist-tags --json 2>$null | ConvertFrom-Json)
  if ($tags.$distTag) { return $tags.$distTag }
  if ($tags.next) { return $tags.next }
  return $tags.latest
}
$CordisVersion = Resolve-VendorVersion '@deepseek-ai/cordis' 'cordis' 'next'
$SchemasteryVersion = Resolve-VendorVersion '@deepseek-ai/schemastery' 'schemastery' 'next'
Write-Ok "DSH $DshVersion · cordis $CordisVersion · schemastery $SchemasteryVersion"
if (-not $HarnessUsable) { Write-Note '未找到 harness checkout：跳过 vendored typert-protocol 重抄' }

# ---------------------------------------------------------------------------
# 2. 同步 vendored typert-protocol（跟随宿主源码重抄）
# ---------------------------------------------------------------------------
Write-Step '同步 vendored typert-protocol'
$vendoredSrc = Join-Path $RepoRoot 'packages\typert-protocol\src'
$hostSrc = Join-Path $HarnessDir 'packages\typert\protocol\src'
if ($HarnessUsable -and (Test-Path -LiteralPath $hostSrc)) {
  Copy-Item -Path (Join-Path $hostSrc '*.ts') -Destination $vendoredSrc -Force
  $hostFiles = (Get-ChildItem -LiteralPath $hostSrc -Filter *.ts).Name
  $extra = (Get-ChildItem -LiteralPath $vendoredSrc -Filter *.ts).Name | Where-Object { $hostFiles -notcontains $_ }
  Write-Ok "已重抄 $($hostFiles.Count) 个源文件"
  if ($extra) { Write-Note "仓库多出（上游已无，未删除，请人工确认）：$($extra -join ', ')" }
} else {
  Write-Note '跳过（无 harness 源码）'
}

# Also re-vendor the manifest's dependency fields. The protocol gains imports
# over time (0.2.3 added @deepseek-ai/dsh-error + @deepseek-ai/dsh-util-values);
# copying only the sources leaves the vendored copy unable to resolve them.
$hostManifest = Join-Path $HarnessDir 'packages\typert\protocol\package.json'
$vendorManifest = Join-Path $RepoRoot 'packages\typert-protocol\package.json'
if ($HarnessUsable -and (Test-Path -LiteralPath $hostManifest)) {
  $hostPkg = [System.IO.File]::ReadAllText($hostManifest, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
  $vendorPkg = [System.IO.File]::ReadAllText($vendorManifest, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
  $deps = [ordered]@{}
  foreach ($prop in $hostPkg.dependencies.PSObject.Properties) {
    $value = [string]$prop.Value
    if ($value -like 'workspace:*' -or $value -like 'workspace:^' -or $value -like 'workspace:~') { $value = $DshVersion }
    $deps[$prop.Name] = $value
  }
  # Peers the code imports at runtime become real deps: the vendored package
  # must resolve them itself, it cannot lean on the host's peer wiring.
  foreach ($prop in $hostPkg.peerDependencies.PSObject.Properties) {
    if ($prop.Name -eq '@deepseek-ai/cordis') { continue }
    if ($deps.Contains($prop.Name)) { continue }
    $deps[$prop.Name] = $DshVersion
  }
  $peer = [ordered]@{}
  foreach ($prop in $hostPkg.peerDependencies.PSObject.Properties) {
    if ($prop.Name -eq '@deepseek-ai/cordis') { $peer[$prop.Name] = "~$CordisVersion" }
  }
  $vendorPkg.dependencies = [pscustomobject]$deps
  $vendorPkg.peerDependencies = [pscustomobject]$peer
  $vendorPkg.version = $DshVersion
  $json = $vendorPkg | ConvertTo-Json -Depth 10
  [System.IO.File]::WriteAllText($vendorManifest, $json + "`n", (New-Object System.Text.UTF8Encoding($false)))
  Write-Ok "vendor 清单依赖已同步（$($deps.Count) 个依赖）"
}

# ---------------------------------------------------------------------------
# 3. 重写清单版本
#    - devDependencies：@deepseek-ai/dsh* 固定到目标版本（编译期类型基线）
#    - peerDependencies：@deepseek-ai/dsh* 改为 ^<目标版本>（DSH 启动兼容性判定
#      读这一条；caret 让同 minor 的后续补丁版本无需再改仓库）
#    - cordis / schemastery：跟随伴生版本，保留原前缀（^ / ~）
#    文本级替换而非 JSON 序列化：保留各清单现有的缩进与字段顺序。
# ---------------------------------------------------------------------------
Write-Step '重写 package.json 版本'
$manifests = @(
  'package.json',
  'packages\arch-lens-backend\package.json',
  'packages\client-arch-lens\package.json',
  'packages\code-index\package.json',
  'packages\code-index-tree-sitter\package.json',
  'packages\typert-protocol\package.json'
)
$totalChanged = 0
foreach ($relative in $manifests) {
  $path = Join-Path $RepoRoot $relative
  $lines = [System.IO.File]::ReadAllLines($path, [System.Text.Encoding]::UTF8)
  $section = ''
  $changed = 0
  for ($i = 0; $i -lt $lines.Count; $i++) {
    $line = $lines[$i]
    if ($line -match '"peerDependencies"\s*:') { $section = 'peer' }
    elseif ($line -match '"(devDependencies|dependencies)"\s*:') { $section = 'dev' }
    elseif ($line -match '^\s*\}[,]?\s*$') { $section = '' }
    if ($line -notmatch '^(\s*)"(@deepseek-ai/[^"]+)"\s*:\s*"([^"]*)"(,?)\s*$') { continue }
    $indent = $Matches[1]; $name = $Matches[2]; $value = $Matches[3]; $comma = $Matches[4]
    $newValue = $value
    if ($name -match '^@deepseek-ai/dsh(-|$)') {
      # workspace: 值引用的是本仓库兄弟包（typert-protocol / code-index 等），保持原样。
      if ($value -like 'workspace:*') { $newValue = $value }
      elseif ($section -eq 'peer') { $newValue = $PeerRange }
      else { $newValue = $DshVersion }
    } elseif ($name -eq '@deepseek-ai/cordis') {
      $newValue = if ($value.StartsWith('~')) { "~$CordisVersion" } else { $CordisVersion }
    } elseif ($name -eq '@deepseek-ai/schemastery') {
      $newValue = if ($value.StartsWith('^')) { "^$SchemasteryVersion" }
        elseif ($value.StartsWith('~')) { "~$SchemasteryVersion" }
        else { $SchemasteryVersion }
    }
    if ($newValue -ne $value) {
      $lines[$i] = "$indent`"$name`": `"$newValue`"$comma"
      $changed++
    }
  }
  if ($changed -gt 0) {
    [System.IO.File]::WriteAllLines($path, $lines, $Utf8NoBom)
    Write-Ok "$relative（$changed 处）"
    $totalChanged += $changed
  }
}
if ($totalChanged -eq 0) { Write-Note '清单已是目标版本，无改动' }

# 文档里的版本线也写死了，一并跟随（tsconfig.base.json 的依赖说明注释）。
$tsconfigPath = Join-Path $RepoRoot 'tsconfig.base.json'
$tsconfigText = [System.IO.File]::ReadAllText($tsconfigPath, [System.Text.Encoding]::UTF8)
$tsconfigUpdated = [regex]::Replace($tsconfigText, '固定 [0-9][^\s]* 线', "固定 $DshVersion 线")
if ($tsconfigUpdated -ne $tsconfigText) {
  [System.IO.File]::WriteAllText($tsconfigPath, $tsconfigUpdated, $Utf8NoBom)
  Write-Ok 'tsconfig.base.json 依赖注释已同步'
}

# ---------------------------------------------------------------------------
# 4. typert 生成器补丁 + pnpm-workspace.yaml
#    补丁按「包名@版本」寻址，DSH 升级后必须同步改名，否则 install 直接失败。
# ---------------------------------------------------------------------------
Write-Step '同步 typert 生成器补丁与 pnpm-workspace.yaml'
$patchDir = Join-Path $RepoRoot 'patches'
$oldPatch = Get-ChildItem -LiteralPath $patchDir -Filter '@deepseek-ai__dsh-typert-generator@*.patch' |
  Where-Object { $_.Name -ne "@deepseek-ai__dsh-typert-generator@$DshVersion.patch" } |
  Select-Object -First 1
if ($oldPatch) {
  $newPatchName = "@deepseek-ai__dsh-typert-generator@$DshVersion.patch"
  Rename-Item -LiteralPath $oldPatch.FullName -NewName $newPatchName
  Write-Ok "补丁改名：$($oldPatch.Name) -> $newPatchName"
} else {
  Write-Note '补丁名已是目标版本'
}

$workspaceFile = Join-Path $RepoRoot 'pnpm-workspace.yaml'
$workspaceText = [System.IO.File]::ReadAllText($workspaceFile, [System.Text.Encoding]::UTF8)
$workspaceBefore = $workspaceText
# minimumReleaseAgeExclude：按包前缀重写版本（dsh* / cordis / schemastery 各自跟随）。
$workspaceText = [regex]::Replace($workspaceText,
  "(?m)^(\s*- '@deepseek-ai/dsh[^@']*)@[^']*(')$",
  "`$1@$DshVersion`$2")
$workspaceText = [regex]::Replace($workspaceText,
  "(?m)^(\s*- '@deepseek-ai/cordis)@[^']*(')$",
  "`$1@$CordisVersion`$2")
$workspaceText = [regex]::Replace($workspaceText,
  "(?m)^(\s*- '@deepseek-ai/schemastery)@[^']*(')$",
  "`$1@$SchemasteryVersion`$2")
# patchedDependencies 的键与路径都带版本号。
$workspaceText = [regex]::Replace($workspaceText,
  "@deepseek-ai/dsh-typert-generator@[0-9][^':]*",
  "@deepseek-ai/dsh-typert-generator@$DshVersion")
$workspaceText = [regex]::Replace($workspaceText,
  "patches/@deepseek-ai__dsh-typert-generator@[0-9][^'`r`n]*\.patch",
  "patches/@deepseek-ai__dsh-typert-generator@$DshVersion.patch")
if ($workspaceText -ne $workspaceBefore) {
  [System.IO.File]::WriteAllText($workspaceFile, $workspaceText, $Utf8NoBom)
  Write-Ok 'pnpm-workspace.yaml 已同步'
} else {
  Write-Note 'pnpm-workspace.yaml 无需改动'
}

# ---------------------------------------------------------------------------
# 5. 安装 → 类型检查 → 构建 → 测试 → 契约/peer 校验
# ---------------------------------------------------------------------------
Push-Location -LiteralPath $RepoRoot
try {
  if (-not $SkipInstall) {
    Write-Step 'pnpm install'
    Invoke-Pnpm @('install')
  }
  Write-Step 'pnpm typecheck'
  Invoke-Pnpm @('typecheck')
  if (-not $SkipBuild) {
    Write-Step 'pnpm build'
    Invoke-Pnpm @('build')
  }
  if (-not $SkipTests) {
    Write-Step 'pnpm test'
    Invoke-Pnpm @('test')
  }
  Write-Step 'pnpm peers check'
  Invoke-Pnpm @('peers', 'check')
  Write-Step 'Remote 契约一致性'
  $contractCode = Invoke-Native 'node' @((Join-Path $RepoRoot 'scripts\check-contract.mjs'))
  if ($contractCode -ne 0) { throw 'check-contract 失败：client bundle 与后端 @Remote 方法集不同步' }
} finally {
  Pop-Location
}

# ---------------------------------------------------------------------------
# 6. 重新挂载到 DSH web profile
# ---------------------------------------------------------------------------
if (-not $NoLink) {
  Write-Step '挂载到 DSH web profile'
  $linkScript = Join-Path $RepoRoot 'scripts\link-arch-lens.ps1'
  $linkArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $linkScript)
  if ($ProfileDir -ne '') { $linkArgs += @('-ProfileDir', $ProfileDir) }
  $linkCode = Invoke-Native 'powershell.exe' $linkArgs
  if ($linkCode -ne 0) { throw 'link-arch-lens.ps1 失败' }
}

Write-Host @"

================ 升级完成 ================
  DSH 基线      : $DshVersion
  peer 范围     : $PeerRange（整条 minor 线，0.2.x 内升级不再需要重跑）
  cordis        : $CordisVersion
  schemastery   : $SchemasteryVersion
  清单改动      : $totalChanged 处
==========================================

生效方式：重启 `pnpm dsh web`（后端插件行在启动时按版本判定装载）。
重启后打开学习台，🤖 悬浮机器人可用即成功；若仍报
'active Service "archLens" is unavailable'，先看启动日志里是否还有
'disabling profile plugin row "arch-lens-backend-local"'。
"@ -ForegroundColor Yellow
