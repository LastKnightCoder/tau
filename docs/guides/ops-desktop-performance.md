# 桌面性能排查

## 获取证据

1. 反馈时记录应用版本、问题出现时间、当时页面、刚进行的操作和持续时长。CPU 与内存截图保留进程名称及 PID。
2. 在反馈的「附带日志」中选择「普通日志」与「性能日志」。异常后重启再提交仍能附带近期本机留档；普通日志用于查看异常与 React 组件栈。
3. 需要本地分析时，命令面板执行「导出性能快照」。渲染窗口无响应时尝试托盘/Dock 中同名入口。自动异常片段位置、保留范围及采集阈值见 [性能诊断架构](/docs/architecture/desktop/performance.md)。

## 读取快照

1. 检查 meta 的版本、会话、CPU 核心数与导出时间。先看 collector 的丢弃、过期操作、存储失败和省略数量，以及 incidentIndex 中未选入片段的时间、会话与采样状态；缺失数据不能解释为没有问题。
2. 优先查看 incidents 的 reasons、状态、beforeAvailableMs 和 summary。recording/interrupted 代表采集尚未完成或中断，后段可能不存在。近期多个会话的片段以 sessionId 区分。
3. 由 summary.processes 找 CPU、RSS 或堆峰值所在 PID，结合 windows、事件 source 的 service/creationTime 和 context 定位窗口、页面、正文及后台任务。与系统截图对比时统一整机/单核口径，GPU RSS 与渲染 JS heap 分开看。
4. 按 operationId/parentId 把 operation-start/end、stage-start/stage、db-command 串起来。对照慢阶段的最大耗时上下文，分辨打开会话、绑定、快照、差异、合并、保存和投影；只有开始没有结束时查看对应阶段和普通日志。不要把 db-command 当成单条 SQL。
5. 在同一时段对照 CPU、堆、事件循环、交互、query/IPC 计数与异常。后台任务按 parentId/operationId 关联到索引、预热、嵌入批次和本地推理阶段，区分排队、模型加载、执行与落库，检查 summary.unfinished 的当前阶段。相同正文或命令反复出现只是候选，需复现确认；单次堆上涨不能证明泄漏。
6. 在普通日志里搜索 React 错误、componentStack、节点身份错误和未捕获异常。性能事件不含错误正文，依靠会话、PID/窗口编号和时间关联。

编辑输入卡顿时，先读 `summary.inputs` 的 `count/observedCount`、最大延迟和 `maxObservedWindowP95Ms`，按编辑器身份、正文 ID 与 `blockCount` 找到问题规模。百分位只覆盖浏览器实际上报的样本，窗口 P95 的最大值不是整段日志的 P95；缺少观测不能当作流畅。

- 对照 `editor.input` 的排队、事件处理和呈现等待：排队长时找输入前的长任务；事件处理长时对照 `editor.snapshot`、`editor.word-count`、`editor.preview`、`editor.notify` 及 CPU 栈；呈现等待长时同时检查 React 后续工作与长帧的脚本、布局、绘制阶段。
- 阶段汇总保留调用数量、平均/最大同步耗时；用最慢调用的时间与上下文关联输入。并发后台工作只在时间上相关，不能仅凭相邻事件判断因果。
- 连续慢输入会触发异常留档及渲染轨迹采集。先对照 `window.show/hide/focus/blur` 和窗口角色排除窗口切换的影响。长帧的 `scriptMs` 是脚本总耗时，`longestScriptMs` 对应最长脚本。用 `label` 和 `sourceCharPosition` 在同一构建的脚本中定位耗时调用。

显卡问题先看 graphics.environment、featureStatus 与 counters 的能力状态。自动采集仅查询基础显卡信息；渲染后端、驱动等缺失字段不能解释成硬件加速关闭，也不要在启动链路补做完整显卡查询。Windows 的 gpuPercent 是按进程最繁忙物理引擎聚合的系统计数；resource 中 cpuMachinePercent/cpuCorePercent 始终是 CPU。计数失败或平台不支持不能解释成显卡空闲。异常片段 graphics 记录短时布局、绘制、栅格化与合成阶段聚合；它不覆盖触发前的 GPU 工作，也不提供原生推理调用栈。

排查反复启动后的卡死反馈时，同时检查 `incidentIndex` 与 `incidents`：详情优先保留跨会话的无响应、异常和至少 5 秒的 UI 阻塞，其余名额兼顾近期现场与有效采样。索引中的 `maxUiBlockedMs` 只统计本次触发及后续采集的 UI 信号；`included: false` 表示详情未选入，不能解释成没有发生故障。仍需核对片段的版本、发生时间、采样覆盖区间及省略数量。

旧快照没有 schemaVersion 2 时按原 renderer/main 数组阅读，不假设它具备操作关联或持久异常证据。

## 内存升高和同步卡死

1. 强制退出后先在普通日志的上次会话找 `[perf:stall]`，按构建和会话匹配同一时段的 `[replica:memory]`、`[replica:work]` 与 `[replica:write]`。当前会话可直接看 `main.stalls`。
2. 在 `main.replicaMemory` 中用时间、线程编号和连接编号比较峰值前后及空闲后的样本。查看是 JS 堆、外部内存还是 SQLite 缓存、语句或差异缓冲上升。用 `workers.latest` 和 `workers.peak` 查其他线程；按采样时间去重，勿累加各线程 RSS 或把临时写盘量算成驻留内存。
3. 用 `main.replicaWork.stages` 的 `syncRound` 对齐 `retries` 和普通日志，检查文件大小、历史与新增记录数、已提交批次、失败阶段、错误码和退避时长。输入改变导致的单会话推迟需要在后续轮次核查补齐情况。若错误码不明确，结合构建映射还原 `locations`，并查看同一轮出现的第一处失败。字段口径见[性能诊断架构](/docs/architecture/desktop/performance.md#主进程内存与同步阻塞)。

4. 查看 `main.replicaPerformance.summary` 和 `slowWrites`。对照 `businessMs`、`normalizeMs`、`persistMs`、`publicationMs` 与 `observedRows`、`checkedScopes`，区分业务执行、捕获、持久化与正文检查。只有浏览记录的独立事务通常不应触发正文检查，有未封存依赖时还需核对关联组。
5. 在 `recentPlans` 中按角色对齐 `write-verification`、`plan-snapshot`、`plan-worker`、`admission`、`install-plan`。父阶段包含子阶段，不能直接相加。用 `main.stalls` 区分等待与主线程阻塞。出现 `REPLICA_VERIFICATION_PENDING` 表示本次业务回调尚未执行，先核查后续核验结果。Agent 扩展超时可按插件和时间比对 `[agent-extension] activation` 与 `runtime` 的阶段、模块加载和 IPC 耗时，再按请求编号查宿主记录。

## 长正文首次打开与保存

在仓库根目录运行 `TAU_PERF_BENCH=1 pnpm --filter desktop exec vitest run --config vitest.eval.config.ts --no-file-parallelism src-electron/eval/replication/content-responsiveness.eval.test.ts`。测试使用独立临时资料库，测量时避免同时构建或执行其他压力任务。

在 `content-responsiveness` 输出中分别检查首次打开、首次对账、首次拆块、后台准备和超限处理。用 `elapsedMs` 看操作总时长，用 `heartbeatMaxMs` 和 `ipcMaxMs` 看最长停顿，结合 `ipcDuringWork` 确认任务完成前能回复独立进程的消息。探针覆盖 Node 进程间通信，窗口绘制和实际设备上的延迟仍需对照反馈快照。

## 手动检查桌面增量同步性能

在仓库根目录先运行 `pnpm db:schema:prepare` 生成并校验数据库结构与加列计划，再运行 `pnpm check:sync-performance`。后者使用 Node 对应的本机 SQLite 绑定，串行运行真实工作线程评测和一致性用例。这两步中，桌面发布命令仅自动执行 `pnpm db:schema:prepare`。复用安装包时检查的仍是当前工作区，需另核对安装包构建来源。

查看 `apps/desktop/output/replica-performance/latest.json` 的生成时间、平台和各档数据，避免误读上次成功生成的报告。时间单位为毫秒。独立浏览操作 P95 应低于 100，最多观察两行且正文检查数为零。外部提交后同水位请求须合并，不得前台全量回放，5 毫秒心跳最大间隔应低于 500。冷开和单次核验等待各低于 15000。事件原件、完整性、外键或收发一致性检查失败时停止发布。

浏览超预算时，先查对应档的 `slowWrites`。按 `operation` 区分打开项目和记录漫步，比较 `elapsedMs` 与 `events` 中来源事务的 `durationMs`，再核对观察范围、回放量、发布检查耗时 `publicationMs` 和提交耗时 `commitMs`。保留报告后在空闲机器复测。

## 视频只有声音或画面停滞

1. 播放问题视频后打开反馈，附带「性能日志」；需要离线分析时执行「导出性能快照」。先按 `media.sessions` 的播放身份、换源代次、页面和时间找到对应记录。重启后同时检查 `incidents[].media` 和 `incidentIndex[].media`。
2. 先读 `assessment.category/confidence/evidence/gaps`，再检查 `native.status/reason`、`probe.status/reason` 和省略计数。关联失败、调试占用或探测缺失时，保留证据不足结论；不要把缺失值当作零。
3. `unsupported-video-config` 要核对源轨道与原生拒绝视频配置的证据；MP4 后缀不代表具体编码受支持。`hardware-decoder-failure` 要查看原生错误和底层原因链，平台解码标志或硬件加速开启本身不是故障证据。
4. `decode-failure` 只定位到解码环节；`presentation-suspected` 需对照无帧窗口中的解码增长和提交帧情况。持续提交合成帧时仍看到黑屏，继续在目标设备核查呈现链路，不能据此认定屏幕已正常显示。
5. 使用记录中事发时的 `environment` 核对系统、构建、显卡驱动和硬件加速；关闭加速重启后若恢复，可作为对照证据。仍失败不能直接排除硬件相关问题，部分编码依赖硬解。

真实链路验证在仓库根目录运行：

```sh
pnpm --filter desktop test:video-diagnostics
```

该环境门控验证需要可执行的 FFmpeg（可用 `TAU_VIDEO_TEST_FFMPEG` 指定），生成合成媒体并在隔离 Electron 中验证正常出帧、预览隔离、视频轨被跳过而音频继续播放、换源、Profiler 共存、源轨道探测、反馈压缩及重启留档。它不读取用户资料库，不做视觉验收；Windows 硬解和驱动故障须在目标 Windows 设备补充复现证据。

## 验证采集开销

```sh
pnpm --filter desktop bench:perf-diagnostics
```

该环境门控基准运行真实记录器的常态、突发事件和 20Hz 编辑输入的采集/合并/摘要，输出每条事件或输入的采集耗时、摘要耗时、保留字节及丢弃数量。它不加载桌面窗口，不能代替目标用户设备上的端到端 CPU 验证。

在目标设备复现时检查 collector.collectionMs 采样事件、事件速率、资源趋势和操作耗时。若采集队列持续丢弃，先缩小高频事件范围或提高聚合程度，再比较相同操作。

## 逐段接纳建议的性能验证

在仓库根目录运行：

```sh
TAU_PERF_BENCH=1 node apps/desktop/scripts/bench-agent-typing.mjs --baseline=HEAD --rounds=3
```

基准比较指定提交与工作区的范围编辑、写入队列和逐段打字实现；在独立 Node 进程中使用真实 Yjs、SQLite 日志和历史，按 1、100、500 块合成正文分别写入 40 段，并检查日志重放、历史重放和撤销。结果写入 `apps/desktop/output/agent-typing-performance/comparison.json`。

对比同一规模各轮的计算耗时、编码边界内存最大采样值和累计全量编码字节；人工打字间隔不计入耗时。采样不包含窗口与渲染端，不能视为 Windows 实际峰值或崩溃复现。提交优化后，将 `--baseline` 指向优化前的提交再比较。

## 项目大目录回归与压力验证

在仓库根目录运行原生基准：

```sh
pnpm --filter desktop bench:project-tree
```

脚本构建生产目录组件，在隔离 Electron 实例的 60 Hz 离屏窗口中分别加载 500、5,000、10,000 条合成笔记。输出在 `apps/desktop/output/project-tree-performance/`：检查 `native-tree-stress.json` 中的挂载数量、正文缓存、预热后 30 次选择的 P50/P95、长任务与 IPC 次数。选择不应触发目录或正文重读；滚动后缓存应受视口约束，折叠后应释放后代正文。`--sizes=500` 可缩小规模；`--skip-build` 只用于复查未改变的构建。

通知竞态、保存和 SQLite 读取压力在 `apps/desktop/` 显式启用运行：

```powershell
$env:TAU_PROJECT_TREE_STRESS='1'
pnpm exec vitest run src/features/projects/components/ProjectView/ProjectList/__tests__ src/features/projects/components/ProjectView/ProjectList/ProjectItem/__tests__ src/features/projects/components/ProjectView/EditProjectItem/__tests__/metadata-sync.test.tsx src/hooks/__tests__/useItemUpdateListener.test.tsx src-electron/main/modules/__tests__/project-tree.test.ts
Remove-Item Env:TAU_PROJECT_TREE_STRESS
```

回归应确认千轮更新无通知回声、旧读取不能覆盖新标题、标题和正文独立更新、离页保存串行、切库响应隔离，以及同帧快速滚动只读取最后窗口。SQLite 读基准使用真实 schema、索引和生产查询，造数阶段移除写触发器以隔离读取成本，不用于评价导入写入性能。

原生基准使用合成 IPC 数据与真实目录渲染器，测量范围为侧栏选择、滚动和折叠，不代表富文本编辑器打开全链路或用户实际资料库延迟。端到端验证应另取相同设备、相同资料库和正文操作的性能快照；视觉验收由用户完成。

## CPU 调用栈与源码位置

1. 检查异常片段的 cpu.status、cpuHistory 与 incidentIndex。普通异常或短卡顿出现 `passive-only` 时，先查时间线和普通日志。若长帧标有 `profilerStartOverlap`，对照 `profilerStartMs` 和 `firstSampleDelayMs` 判断采样启动的影响。命令耗时可能包含等待业务让出线程的时间，不能直接从长帧中扣除。skipped/failed/interrupted 时先读 reason，不把缺失样本当作空闲。complete 时对照 actualDurationMs、summary.sampledMs、omittedSamples 与 profileOmitted，确认样本覆盖范围。
2. 使用 cpu.buildId 查找构建机器保存的 `apps/desktop/output/diagnostics-symbols/<buildId>/`。同版本重新构建的 map 也不能替代原归档；当前本机 `latest.json` 只用于检查当前产物。
3. 在 `apps/desktop/` 运行离线映射；`--log` 可附普通日志以映射异常/React 栈，`--profiles` 可导出还原后的 V8 profile。输入支持 JSON 与 gzip。

```sh
node scripts/perf-symbolicate.mjs \
  --input /path/to/feedback-perf.json.gz \
  --symbols output/diagnostics-symbols \
  --log /path/to/feedback-log.log.gz \
  --output /path/to/report.json \
  --profiles /path/to/cpu-profiles
```

4. 按 report 中的 original.file/line/column 查看热点和异常栈；unmapped 表示未能可靠还原，按具体原因补齐归档或位置。`cpu-*.cpuprofile` 可交给支持 V8 profile 的分析工具查看调用树。
5. 将 selfMs、totalMs 与同期操作阶段/CPU 趋势对照。采样只覆盖触发后的短窗口；主要为 idle 时先检查异常是否已经结束。GPU、原生线程和 Web Worker 不在这些 JS 样本中。

## 构建归档与采样验证

生产 Vite 构建后运行 `node scripts/verify-perf-symbols.mjs`，确认各目标的映射与当前产物哈希一致、客户端目录无 map。桌面打包流程已包含此检查；每份已分发安装包的 buildId 目录应随构建产物保留，发布时单独上传到 R2 的 symbol 前缀。

```sh
pnpm --filter desktop test:perf-cpu
node --test apps/desktop/scripts/__tests__/perf-symbolicate.test.mjs
```

真实采样验证运行隔离的临时 Electron 实例，检查主线程忙碌时 worker 停止、renderer 热点、调试占用、取消、显卡环境、渲染轨迹聚合和路径清理；不读取用户资料库。它是环境门控验证，不能替代目标设备上的开销对比。

## R2 归档上传与取回

1. 复用发布桶 `tau-release`：安装包与更新清单使用 `desktop/`，源码映射使用 `desktop-symbols/<buildId>/`。归档包含源码，公开发布桶中的归档也遵循该桶的公开访问配置；目录前缀不隔离访问权限，`no-store` 只控制缓存。
2. 在本机或 CI 的私有环境配置现有 `R2_ACCOUNT_ID`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`，Token 需要对 `tau-release` 的发布与 symbol 前缀有对象读写权限。脚本不创建桶，不在仓库或命令参数中保存凭据。
3. 正式版发布在仓库根目录运行 `pnpm publish:desktop` 即可，脚本会自动构建并先归档 map，再发布安装包和更新清单。每次独立构建生成不同 buildId，因此 Mac、Windows 同版本分别构建不会混用；一次 JS 构建用于 Mac 多架构安装包时共用映射。

仅需单独校验或补传 map 时，可以继续使用下列命令。默认读取本机归档目录的 `latest.json`；历史构建用 `--build-id <ID>`，其他构建机器复制来的目录用 `--symbols <目录>`。

```sh
pnpm publish:desktop-symbols --dry-run
pnpm publish:desktop-symbols
```

上传前核对三个目标清单与每份 map 的 SHA-256，只打包清单引用的 map 和清单。ZIP 与描述文件存放在 `tau-release/desktop-symbols/<buildId>/`；完成描述文件最后以条件写入提交，上传中断时可安全重试。同一 buildId 的相同内容直接复用，内容不同拒绝覆盖。

4. 收到性能日志后，使用其 `cpu.buildId` 取回；下载完成后沿用本指南的离线映射命令。

```sh
pnpm fetch:desktop-symbols --build-id <日志中的buildId>
```

下载会校验 ZIP 大小、SHA-256、条目路径及各 map 哈希，全部通过后才将目录原子移动到本地 `apps/desktop/output/diagnostics-symbols/<buildId>/`。本地相同内容直接复用，不覆盖不同内容。压缩文件及解压后内容均有 512 MiB 上限；临时目录在成功或失败后清理。

安装包在构建完成时自动将文件哈希与 buildId 绑定到产物目录下的 `.build-receipts/`。`publish:desktop --skip-build` 会沿用绑定中的 ID；已有安装包被改动或缺少绑定时必须重新构建，不能用最新 map 代替。跨机器复制安装包时同时复制对应绑定记录；正式发布可自动从 R2 的 symbol 前缀取回缺失的历史 map，本地 dry-run 则须事先取回。

发布的 `--dry-run` 会核对安装包绑定和 map，并在临时目录打包校验，全程不访问 R2。取回历史归档不会修改本机的 `latest.json`；map 归档失败不会继续发布安装包或更新清单。
