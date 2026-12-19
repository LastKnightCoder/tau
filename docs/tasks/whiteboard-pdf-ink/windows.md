# 在 Windows 接手白板与 PDF 手写验证

这份手册交给 Windows 电脑上的 Agent。用户提供含目标提交的工作区或已获授权的源码交接包，指定要测的提交。由 Agent 检查环境、构建、执行、诊断、复测和回传结论。无需用户手工跑命令。当前文档提供验证路径，不代表 Windows 已通过。

## 可直接用于新会话的交接语

> 请在这台 Windows 电脑上接手 Tau 手写验证。先读 docs/tasks/whiteboard-pdf-ink/windows.md 和 README.md，核对收到的完整提交号与样本，再用隔离资料库跑适用的现有基线和本批手写场景。由你负责性能、行为和专用测试画面的视觉评审。记录真实硬件、输入方式、未覆盖项、复现和复测结果。禁止覆盖个人资料或发布安装包。把脱敏报告和样本校验值留在本机并说明怎样交回原分支。

## 一、先让两台电脑测到同一份代码

交接方在开发机的手写 worktree 里执行以下命令，把完整 HEAD、待测范围和构建前提交给 Windows。分支名为 `codex/whiteboard-pdf-ink`。本地提交不会自动出现在另一台机器上。不要携带未提交源码、Mac 的 node_modules、target、构建缓存或签名资料。

```sh
git status --short --branch
git rev-parse HEAD
git submodule status
```

若 Windows 已有该提交，直接使用。若已获授权的远端包含该提交，可从对应源获取。也可以用以下离线方式，选两台电脑都已拥有的祖先提交作为 BASE。先检查差异范围，只打包允许转移的提交。Git bundle 不含子模块仓库、未提交样本或忽略的产物。

```sh
# 在 Mac 的手写分支执行。BASE 由两机实际共同提交确定。
git merge-base --is-ancestor "$BASE" HEAD &&
git log --oneline "$BASE"..HEAD &&
git diff --stat "$BASE"..HEAD
# 核过范围后再执行。使用新的输出路径，不覆盖历史包。
mkdir -p output/ink-validation
git bundle create "output/ink-validation/ink-$(git rev-parse --short HEAD).bundle" refs/heads/codex/whiteboard-pdf-ink "^$BASE"
```

在 Windows 现有仓库中使用 PowerShell。仅缺少提交时需要 bundle。核对交接方的完整提交号，不把默认分支最新版本当手写分支。资料不全先完成预检，缺失项回报给交接方。

```powershell
git status --short --branch
$Expected = Read-Host '交接方的完整 Git 提交号'
if ($Expected -notmatch '^[0-9a-fA-F]{40}$') { throw '需要完整的 Git 提交号' }
git cat-file -e "$Expected^{commit}" 2>$null
if ($LASTEXITCODE -ne 0) {
    $Bundle = Read-Host '本地受信任的 Git bundle 绝对路径'
    git bundle verify "$Bundle"
    if ($LASTEXITCODE -ne 0) { throw '缺共同基线或 bundle 不完整' }
    git fetch --no-tags "$Bundle" refs/heads/codex/whiteboard-pdf-ink
    if ($LASTEXITCODE -ne 0) { throw '未取得目标提交' }
    if ((git rev-parse FETCH_HEAD) -ne $Expected) { throw '交接包版本不符' }
}
$Worktree = Join-Path (Split-Path (git rev-parse --show-toplevel) -Parent) ("ink-check-" + $Expected.Substring(0, 10))
if (-not (Test-Path -LiteralPath $Worktree)) {
    git worktree add --detach "$Worktree" "$Expected"
    if ($LASTEXITCODE -ne 0) { throw '无法建立验证工作树' }
}
Set-Location -LiteralPath $Worktree
if ((git rev-parse HEAD) -ne $Expected -or (git status --porcelain)) { throw '验证目录提交不符或已有改动，保留现场' }
```

以上 Read-Host 的值从实际交接信息取得，Agent 操作时可以直接赋值。已经在干净的目标工作树时核对 SHA 即可。验证使用独立工作树。如果需要修代码，先在验证工作树创建 `codex/` 修复分支，保留原失败的提交和结果，修后重新标记测试版本。

## 二、准备 Windows 环境

- 从仓库根运行。记录 Windows 版本、处理器架构、内存、GPU 和驱动、显示缩放、刷新率、输入设备及是否远程桌面。保持真实前台会话，避免锁屏、遮挡和同时构建。远程桌面帧数据单列。缺物理笔时只验鼠标与模拟笔。
- 参考本次 Mac 基线 Node 24.21.0。Node 需支持 `node:sqlite`，pnpm 版本以本次根 package.json 的 packageManager 为准。使用 Windows 自己的依赖。原生 SQLite 需编译时检查 Python、VS 2022 C++ 工具链与 SDK，优先使用仓库脚本。不要从 Mac 复制原生模块。
- 检查子模块；缺少本批依赖时按主仓锁定的版本初始化。若拿不到相关子模块，标记受影响范围。Git bundle 本身不能证明子模块齐备。

```powershell
node --version
node -p "require('./package.json').packageManager"
pnpm --version
git submodule status
pnpm install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { throw '依赖安装失败' }
node -e "require('node:sqlite')"
if ($LASTEXITCODE -ne 0) { throw 'Node 缺少 SQLite 支持' }
```

## 三、可以立即执行的现有基线

按下面各段顺序，在同一 PowerShell 会话运行。每个步骤检查退出码和实际用例数。失败先保全日志，能单独执行的其他步骤继续。每次复测新建输出目录。日志默认只留本机。

```powershell
$Run = (Get-Date -Format 'yyyyMMdd-HHmmss') + '-' + (git rev-parse --short HEAD)
$ReportDir = Join-Path (Get-Location) "output/ink-validation/$Run/windows"
New-Item -ItemType Directory -Path $ReportDir -ErrorAction Stop | Out-Null
git rev-parse HEAD | Set-Content (Join-Path $ReportDir 'commit.txt')
function Invoke-TauInkCheck {
    param([string]$Label, [string]$Program, [string[]]$Parameters)
    & $Program @Parameters 2>&1 | Tee-Object -FilePath (Join-Path $ReportDir "$Label.log")
    $ResultCode = $LASTEXITCODE
    "$Label $ResultCode" | Add-Content (Join-Path $ReportDir 'exit-codes.txt')
    if ($ResultCode -ne 0) { throw "$Label failed ($ResultCode)" }
}
foreach ($Case in @('长笔迹','混合页面连续写入','替换折点')) {
    Invoke-TauInkCheck "B1-$Case" 'pnpm' @('--filter','@tau/whiteboard','test','src/__tests__/collaboration-products.test.tsx','-t',$Case)
}
Invoke-TauInkCheck 'B2' 'pnpm' @('--filter','desktop','exec','vitest','run','src/features/pdfs/reader/__tests__/engineAdapter.test.ts','src/features/pdfs/reader/__tests__/useAnnotationSync.test.tsx','src/features/pdfs/reader/__tests__/pdfExport.test.ts')
foreach ($Case in @('白板存储类型往返','坏白板契约','白板富文本并发')) {
    Invoke-TauInkCheck "B3-$Case" 'pnpm' @('--filter','desktop','exec','vitest','run','--config','vitest.eval.config.ts','src-electron/eval/replication/whiteboard-state.eval.test.ts','-t',$Case)
}
Invoke-TauInkCheck 'B4' 'pnpm' @('--filter','desktop','exec','vitest','run','src-electron/main/modules/whiteboard-documents/__tests__/realtime.test.ts')
```

B1 检查笔迹分段，B2 检查既有 PDF 标注，B3 检查白板复制，B4 启动本机临时协作服务。测试名称或文件演进时，先查同语义后继。未匹配用例不得记为通过。

**Chromium 模拟笔。** 缺 Chromium 时先执行 `pnpm --filter desktop exec playwright install chromium`。三档逐轮保存点数对账、最长帧、P95 与追加耗时。只在同机同条件下判定回归。

```powershell
Invoke-TauInkCheck 'S1' 'node' @('apps/desktop/scripts/bench-whiteboard-ink.mjs')
Invoke-TauInkCheck 'S1-large' 'node' @('apps/desktop/scripts/bench-whiteboard-ink.mjs','--large')
```

**Electron 实窗。** 先做构建与启动检查。确认当前提交的 `apps/desktop/e2e/content-production/bootstrap.cjs` 仍重定向用户、会话和主目录，测试只用临时库。使用干净 PowerShell 会话，不继承其他构建的覆盖路径、调试开关或自定义服务地址。第一条桌面用例要显式打开环境开关，不能把 skipped 当成功。

```powershell
Invoke-TauInkCheck 'build' 'pnpm' @('--filter','desktop','exec','vite','build','--configLoader','runner')
Invoke-TauInkCheck 'startup' 'node' @('apps/desktop/scripts/verify-renderer-startup.mjs')
$PreviousInkFlag = $env:WHITEBOARD_INK_DESKTOP
try {
    $env:WHITEBOARD_INK_DESKTOP = '1'
    Invoke-TauInkCheck 'ink-window' 'pnpm' @('--filter','desktop','exec','playwright','test','e2e/whiteboard-ink-desktop.spec.ts')
} finally {
    $env:WHITEBOARD_INK_DESKTOP = $PreviousInkFlag
}
Invoke-TauInkCheck 'pdf-pan' 'pnpm' @('--filter','desktop','exec','playwright','test','e2e/whiteboard-pdf-pan.spec.ts')
```

## 四、可单独接手的 M0 实验室

已有单页时直接打开 `Tau-Ink-Lab.html`，按[三分钟评审](laboratory.md#三分钟评审)复测。需要在 Windows 构建并核对原生与 Wasm 时，在仓库根使用本机 Rust 和 `wasm32-unknown-unknown` 目标，执行下面的命令。不要复制 Mac 原生产物。`--candidates` 额外检查两个移动目标，无相关工具链时无需为本次桌面验证执行。

```powershell
Invoke-TauInkCheck 'lab' 'node' @('docs/tasks/whiteboard-pdf-ink/lab/run.mjs','--lab','--curves')
Invoke-TauInkCheck 'million' 'node' @('docs/tasks/whiteboard-pdf-ink/lab/run.mjs','--bench')
```

将本机 `output/ink-exploration/` 的 parity.json、curves.json 和 benchmark.json 连同本次提交号一起留存。与 [Mac 离线证据](exploration.md) 比较几何和行为。计时分开报告，跨平台差异先保留输入与第一个偏离位置。Windows 尚未执行这组验证。

## 五、引擎实现后追加的验证

从同一交接包读取输入样本版本、哈希、笔型版本和预期结果。Windows 用 `Get-FileHash -Algorithm SHA256` 核对传入文件。缺少新引擎、指定样本或运行入口时标为未执行。禁止用旧版白板、PDF 卡拖动或编译成功替代新功能通过。

1. 重放 E1。等宽横线从 (0,0) 到 (100,0)，擦除 x=40 到 60 的区域，平移 (20,10)。重开后 (30,10)、(110,10) 命中，(70,10)、(30,0) 不命中。逐步撤销只在发起编辑的会话验证。
2. 在收到的 iPad 样本上擦除中段并保存，输出可移交的操作和笔迹文件给 Android 手机继续圈移，最后回 iPad 复核。测试副本用文件往返、真实增量、房间重放分别登记，不能互相代替。
3. 在系统支持的 100%、125%、150% 等实际缩放下检查 PDF 旋转页、白板卡片遮挡、工具栏、笔迹交接和导出。记录实际可测档位，不擅改日常系统设置。若有 Windows 笔再测压感、手掌及长笔。

## 六、怎样把结果交回去

由 Windows Agent 在 `$ReportDir` 写 `report.md`，结果字段如下。按授权将脱敏报告、最小失败样本和必要的输出包交回原工作区，附 SHA-256。不要提交大日志、真实库、设备序列号或账号信息。没有共享存储时提供本机文件路径和可复制的摘要，不声称另一台机器已收到。

```text
受测完整提交 / 本地改动 / 构建方式 / 样本包版本和摘要
Windows 与硬件 / 显示与输入 / 本地或远程会话
每项场景编号 / 命令与退出码 / 实际通过、失败、跳过数
各轮耗时与最长停顿 / 对账实际值 / 视觉证据及结论
最小复现 / 修复提交 / 同样本复测 / 未覆盖能力与原因
回传文件名、相对路径和摘要 / 下一台设备接着执行的动作
```

接收方先核对提交与摘要，只把对应 Windows 组合的结果记入 [验证矩阵](verification.md#证据表)。不确定的版本保留为诊断线索，不能替代目标构建的发布证据。
