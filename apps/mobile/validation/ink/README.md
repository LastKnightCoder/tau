# Tau Ink Lab

Tauri 独立调试应用，包名 `com.txiong.tau.inklab`。只使用应用沙箱，自动试验不访问正式 Tau 数据、账号或协作服务。无需启动前端服务。当前构建目标为 Apple Silicon Mac、iOS ARM64 和 Android ARM64。

## 准备与构建

先在仓库根目录安装工作区依赖。使用本机的 Python 3、Node、Xcode、XcodeGen、Android SDK、JDK、NDK 和 Rust。SDK 需有 `platform-tools`、`build-tools`、`platforms;android-36`、`cmdline-tools/latest` 及 `system-images;android-35;default;arm64-v8a`。先确认 `ANDROID_HOME`、`NDK_HOME`、`JAVA_HOME` 指向对应工具。

```sh
cd apps/mobile/validation/ink
rustup target add wasm32-unknown-unknown aarch64-apple-ios-sim aarch64-apple-ios aarch64-linux-android
python3 simulators.py start sim android
python3 build.py sim android
python3 trial.py sim android --install --case input
```

`sim` 使用 `TauInkLab_Air11`，默认 Xcode iOS 26.3 运行时，可传 `--runtime` 指定已安装版本（如 `26-3`）。`android` 使用 `TauInkLab_Tablet`，串口 `emulator-5582`。首次生成 Tauri 工程，后续在同一工程增量构建。不同 iOS 目标共享 Xcode 归档路径，须串行构建。构建包、实验与日志都在仓库根目录 `output/ink-mobile/`。不要把原始设备日志或带本机签名的包上传。

只在获得设备授权、本人没有试写时使用 `ipad`。需要唯一一台数据线配对、已解锁、开发者模式开启的 iPad 和本机覆盖该设备与包名的开发描述文件。会替换并重启同名验证应用。`python3 build.py ipad` 后执行 `python3 trial.py ipad --install --case fault`。试验只传合成数据，结束后轻点画面返回书写稿。正常重开直接进手写区。试写期间停止外部驱动。

### 真机与紧凑窗口

- `phone` 为专用 iPhone SE 三代模拟器，复用 `sim` 包。运行 `python3 simulators.py start phone` 及 `python3 trial.py phone --install --case pdf`。用 `--theme dark` 检查深色，`python3 system_input.py sim --tool landscape` 检查专用 iPad 模拟器横屏，横屏步骤用 Pillow 读取图片的显示方向。
- `handset` 为明确选定的 Android ARM64 手机。按 [Android 调试桥指引](https://developer.android.com/tools/adb#wireless)配对后，以手机无线调试主页当前连接端口连接。已配对仍无设备时先检查同一局域网与连接端口。不要重启正在跑别的任务的 ADB 服务。可用独立本机端口 `adb -P "$INK_ADB_PORT" start-server`，再用同一端口执行 `adb -P "$INK_ADB_PORT" connect "$INK_ANDROID_PHONE"`。端口、目标仅保留在本机环境变量中，勿写入脚本或共享日志。
- 运行 `python3 build.py android`，确认终端内 `INK_ANDROID_PHONE` 为准确的已授权设备选择器，`INK_ADB_PORT` 默认为 5037。执行 `python3 trial.py handset --install --case input`。外部脚本只操作该包自己的沙箱。应用画面由自身 Window 的 PixelCopy 提供，Android 8 以下加 `--no-snapshot`。测试结束执行 `python3 devices.py handset launch` 进入普通试写，确认后释放本次专用 ADB 服务。不要在他人试写时重装或重启。真机不接收模拟器的系统手势注入。

### 同版本真机短测

先按上节选定闲置的测试机。Android 也可用 USB 连接，`INK_ANDROID_PHONE` 取已授权的准确选择器。先确认没有人在写，解锁后停在系统桌面。驱动在覆盖安装、计时和冷重开前检查手机锁屏和前台，遇到其他应用即停止。不要通过切走其他应用或改变锁屏、亮度、刷新率来完成测试。iPad 需要有线、已配对且解锁。只运行独立 Lab，记录供电、温控和实际刷新率，试写文件只比对大小和修改时间。

```sh
python3 build.py android
python3 latency.py handset --install --quick
python3 latency.py handset --variant aligned --lean --view-preview --schedule
python3 latency.py handset --variant aligned --lean --view-preview --schedule --observe
python3 latency.py handset --variant aligned --lean --view-preview --schedule --pressure render
python3 latency.py handset --variant aligned --lean --view-preview --schedule --pressure render --sliced
```

最后两组只比较重绘另一页的调度。`--sliced` 在相同压力下把每次重绘分到多个刷新周期，按含像素读回的分片耗时调节下一片笔数，核对 16 次各 800 笔、最终像素和落盘内容。对照前台等待和后台完成时间，必要时按反向顺序复核。

定位分片停顿时，最后一条命令可另加 `--read-often`，只给另一页的画布设置频繁读取提示。看 `redraw.frequent` 的实际属性及 `submitMs`、`readMs` 两项分布。`slowest` 保留最慢分片的起止、任务序号、笔数及开始读取时刻。`drawOverlap`、`readOverlap` 按已记录的页面长间隔分别计算交集，可能重复计数。读取区间包含等待栅格化的时间。不能用该对照推断前台画布也应更改设置。

手机试验中有人接手时停止本轮，不再安装或重启。Android 在按时间回放期间触碰画板会打断回放，终止这次回放的接触不写入隔离稿。回放成功或失败后都可轻点返回手写区。用专用模拟器运行 `python3 lifecycle.py android --touch-stop` 检查中断时已确认的合成稿不变，能回到正常启动。该命令会在模拟器内注入系统触摸，不接收真机目标。

有 iPad 时从同份源码执行 `python3 build.py ipad`，先跑 `python3 latency.py ipad --install --quick`，再用 `python3 latency.py ipad --variant aligned --lean --view-preview --schedule --prefer-clone`。两台设备都空闲并已装好时可用 `python3 latency.py handset ipad --quick` 逐字节比较。试验覆盖合成稿，重开后按画面提示回到试写。真机只允许显式快测或指定单组。iPad 无法归属的独立网页进程记作不可用。

`summary.json` 的 `build.id` 对应共同源码、夹具及实际 Wasm，回放和重开须与本机构建记录相符。Android 模拟器和手机共用一个 APK，另核对设备安装文件与本地包的 SHA-256。没有标识的旧包先重建。相同标识不代表平台、编译选项、时钟和负载一致。两端计时结果分开报告。

## 日常快测

在专用模拟器启动、构建成功后运行 `python3 latency.py sim android --install --quick`，已安装本次构建时省去 `--install`。只改一端时可以只列该端。两端同时跑一个受控积压样本，检查每笔预览完整性、合并、取消、原生与 Wasm、待确认内存、保存与重开，双端运行还逐字节比较结果。iPad 模拟器快测优先克隆已确认的文件前缀，`cloned` 是实际命中次数。失败先复现这一个样本。合成稿会被覆盖。

日常修改只跑受影响的检查。几何滤波优先跑桌面原生与 Wasm、轮廓，再做小字对照。需要判断长期趋势时才单独启动持续回放，把该端留给测量，其他检查可在另一端或桌面继续。长测按候选和测量目标复用，记录计时误差和主机负载。不要用快测时间作设备性能结论。

运行 `python3 trial.py sim android --case handwriting` 检查自然书写。三行依次使用原始输入、上一版自然笔与当前自然笔（模式 0、13、14），后两行配合压力曲线 3，核对原始采样、原生计算、Wasm 对账和重读。用 `--case resume` 另测冷启动。`python3 contour.py --edges` 从桌面 Wasm 的实际绘制测量边缘起伏，检查切口与命中。该场景只对专用模拟器开放，替换合成试验稿。桌面复现见[自然书写记录](/docs/tasks/whiteboard-pdf-ink/natural.md)。

运行 `python3 trial.py sim android --case selection --no-snapshot` 核对密集圈选。按[真机检查](#同版本真机短测)确认设备空闲后，也可单独使用 `ipad` 或 `handset`。需要更新验证包时加 `--install`。仅使用合成稿，真机不注入系统手势、不截屏。完成后轻点提示返回试写区。

`selection` 固定用模式 13 的 800 笔比较显示开销，选中左半页 400 笔，移动 18 帧后按小数位移松手，核对一次撤销。报告中 `open`、`enter`、`pick`、`release` 分别对应整页首次绘制、进入套索、圈选和松手。`call` 是手势与刷新调用耗时，`gap` 是接下来两帧的最大回调间隔，`drag` 和 `after` 记录连续拖动与松手后 16 帧的间隔分布。单位都是毫秒，不含保存耗时。

### M1-C 可靠性快测

按问题选择对应命令。只在专用模拟器上注入输入。已安装当前构建时省去 `--install`。

```sh
node --test web/pointer.test.mjs web/preview.test.mjs
python3 trial.py sim android --install --case arbitration --no-snapshot
python3 trial.py sim android --case shortLine --no-snapshot
python3 trial.py sim android --case continuation --no-snapshot
python3 trial.py sim android --case erase --no-snapshot
python3 trial.py sim android --case erase --theme dark --no-snapshot
python3 trial.py sim android --case pdf --no-snapshot
python3 trial.py sim android --case fault --no-snapshot
python3 trial.py sim android --case sampleSwitch --no-snapshot
python3 trial.py sim android --case reconnect --no-snapshot
python3 trial.py sim android --case resume --no-snapshot
python3 trial.py sim android --case recovery --no-snapshot
python3 trial.py sim android --case recovery --lean --no-snapshot
python3 system_input.py sim --tool web-pairs
python3 system_input.py sim --tool web-pen
python3 system_input.py android --tool web-pen
python3 system_input.py sim --tool multi-touch
python3 system_input.py sim --tool erase
python3 system_input.py sim --tool touch-reentry
python3 system_input.py android --tool stylus-reentry
python3 system_input.py android --tool stylus-contacts
```

`web-pen` 用系统触摸在 WebView 里交替点按和短划，与 `pen` 共用 12 组坐标。检查每笔位置、点划形状和保存，WebView 还要冷重开比对字节。最大起点误差见 `offsets.json` 中各笔物理像素误差的最大值。

`multi-touch` 在专用 iPad 模拟器上分别用原生和 WebView 通道。允许手指书写时，系统双指从中间向外移动，只应接纳其中一指，轨迹不能串到另一侧。之后的单指点按应准确落在指定位置。检查两笔落盘和冷重开。该测试不模拟 Pencil 笔尖与掌根同时接触。

`touch-reentry` 只在专用 iPad 模拟器的隔离画板中使用窄画板。系统先画横线，再切到局部橡皮，双指旋转一周。只接纳一指，检查同次出界回入、两端切口、中段保留与冷重开。原生另查预览点和出入次数。常规 `--tool erase` 仍测板外抬起再落下。

`trial.py --case erase` 在 WebView 合成擦除期间派发清空点击，核对抬笔后立即撤销和重做。`--case pdf` 在两倍放大时出界回入，延后原生消息到缩回整页后投递，核对中间笔画、落盘和撤销。

`stylus-contacts` 仅在专用 Android 模拟器运行。先构建并安装 Lab，保持前台。驱动复用工程的 Gradle 和本机缓存，临时构建并安装 `touch/android` 中的测试包。目标系统需 Android 13 或更新版本。驱动检查模拟器名称、隔离请求和前台应用，拒绝替换同名包，结束时卸载测试包。首次取不到活动窗口时，检查系统是否仍在启动。

原生和 WebView 各检查一次笔先落、手指先落、手指仍在时提笔再写、整次取消、单指针取消和橡皮越界回入。核对合成稿的各点位置、压力、相对时间和冷重开内容。`summary.json` 保存每笔点数与最大误差。事件时间按 4 ms 间隔构造，不能用来测物理延迟或判断系统对掌根的分类。

Android 的 WebView 模式仍由页面接收指针、绘制和保存。混合输入时，宿主会把画板内起笔的触控笔单独交给 WebView，并转交系统的取消信号。比较浏览器原生事件行为时需注明这一步。PDF 平移和画布外的单独操作沿用原路径。

`shortLine` 检查快速轻划、点按、自然细线、弱压跳变、页面指针、笔尖命中擦除、撤销和冷重开。几何对照在仓库根目录运行 `node docs/tasks/whiteboard-pdf-ink/lab/run.mjs --bounded`，包含原有轮廓组及单向急停样本。新压感笔在抬笔时选择是否保留原始短线位置，已有笔按保存的参数显示。

`continuation` 只用专用模拟器，走合成 WebView 指针、页面按钮、写入中断、重试、撤销、重做和重开。正常试写没有自动接线。符合条件时画布下方显示「试接第几笔」，点它才新增一段独立的连接。点一次撤销只移除连接，点重做恢复。切页、重开、切换工具和编辑都会清除候选。连接和两次接触是三个可独立编辑的笔画。

`erase` 分别检查回放与擦除交叠、取消、出界回入、重开与长擦。WebView 接受落笔或收到原生橡皮预览时结束回放。在这两种手势期间点回放，当前输入优先。空擦不能改变切口边缘的像素、内容或撤销历史。检查平移后的边界、沿原路重擦和穿越折线切口，`repeatMs` 单独计重开后重复擦过 2,401 点长线的页面处理耗时。用 `python3 contour.py --edges` 复核不同缩放下的局部擦除和整笔删除，先按[边缘对照说明](/docs/tasks/whiteboard-pdf-ink/natural.md#复跑边缘对照)生成 Wasm。

合成页面指针测试在同一笔中分别从左右边界移出、回入，穿插手指取消。iPad 模拟器的系统手势在板外抬起后另起一次擦除，Android 模拟器的系统触控笔在同一次接触中两次跨出再回入。三者不互相替代。需要退后台时运行 `python3 lifecycle.py sim --seconds 18` 或 `python3 lifecycle.py android --seconds 9`，必须捕获到后台切换并重开对账。

iOS 的 `shortLine` 表示抬笔时采用了短线原始位置。`maxStep` 是相邻采样最大位移，`maxReturn` 是连续两步回到起点一个画板单位以内时最大的回程位移。`peakPressure` 为峰值压力，缺压时为 −1。`estimatedForce` 和 `estimatedLocation` 分别记录系统标为估计值的压力和位置的采样个数。各项只描述已经送达应用的触点。

若两次已接纳的压感笔接触连续、处于同一布局，且中间抬笔大于 0 且不超过 16 ms，iOS 的后一笔还可显示 `gapDistance`（原始端点距离）、`firstStep`（第二笔第一步长度）和 `turnDegrees`（接点两侧各取至多四步得到的方向夹角）。距离单位为画板单位。没有第二点时省略步长，任一侧方向不明时省略角度。诊断不含原始坐标或绝对方向，折返不能直接判为错误。

授权试写后用 `python3 devices.py ipad diagnostics` 只读最后一份诊断。先核对采集时间和普通试写标识，旧版没有时间时不能仅凭最新文件认定复现。不要重启或安装。输出只有计数、模式与最近触点摘要，不提取手稿。iOS 的 `fingerOverlap` 只记录收到的手指触点是否与笔重叠，`ignoredFingers` 为上次接触结束以来被忽略的手指落下次数。`accepted` 代表页面接纳，`changed` 表示稿件内容发生变化。确认落盘另看保存状态，无法从撤帧回执推断。详见[排查顺序](/docs/tasks/whiteboard-pdf-ink/reliability.md)。

### M1-B 专项短测

先安装当前构建。按改动选一项运行，计时期间暂停其他构建与压测。以下命令仅接受专用模拟器，使用合成稿，不录屏。

```sh
python3 budget.py save sim android
python3 budget.py frames sim android
python3 budget.py frames sim android --reverse
python3 trial.py sim android --case fileHeap --no-snapshot
python3 trial.py sim android --case fileHeap --reverse --no-snapshot
python3 trial.py sim --case allocations --view-preview --no-snapshot
```

- `save` 对比 800 笔底稿后的逐笔保存，按实际复制或克隆计时，模拟替换前中断、重试、过期基线及撤销后分叉，核对重开。只有 iOS 尝试克隆，未命中时按复制统计。
- `frames` 让另一张密集页与前台书写争用时间。两组都要完成 16 次刷新并核对最终像素。`blockMs` 是单次占用，`redraw.elapsedMs` 是整页完成时间，`completedMs` 是发出预览至绘图调用结束。`--reverse` 交换组序。
- `fileHeap` 只在专用模拟器上运行。依次测整稿写入、以 JSON 字符串读取、以原文件字节读取，再反序执行。`--reverse` 将首组换成字节读取。每次读取均与合成稿全文比较。`readings` 的 `heapKiB` 是在用堆，`memoryKiB` 是平台进程占用，两者分列。
- iOS 的 `allocations` 先按正反序对照只传到 Rust 的数组 `transport`、继续传给 Swift 的数组 `payload` 和紧凑采样 `packed`，再测预览和文件操作。`report.json` 中读相邻采样的增量，避免把保留空间、在用字节和物理占用混算。详细口径见 [M1-B 记录](/docs/tasks/whiteboard-pdf-ink/performance.md)。

## 长帧和内存复查

在已启动的两台专用模拟器重建当前版本后执行。使用受控合成稿 `fixture`，运行后会被替换。计时期间不录屏，双端对照用同一个命令串行执行。

```sh
python3 latency.py sim android --install
python3 latency.py sim android --pipeline
python3 latency.py sim --variant ready --seconds 1800
python3 latency.py android --variant ready --seconds 1800
python3 handoff.py sim --direct --diagonal --dense
```

- 默认按整页、增量、增量、整页、整页、增量轮换。`--pipeline` 对照增量组、原生帧回调直接交付组、另加页面准备组。`--variant` 可选 `full`、`tail`、`direct`、`ready`、静止底图反例 `frozen` 或按列调整分块的 `aligned`。后者沿用 `ready` 的交付和准备步骤。`--seconds` 只配合单组，持续时间以完整一轮结束为界。`--direct` 只用于确认分块交付画面，不参加计时。`handoff.py` 改传 `--aligned` 可录制按列分块组。
- 记录中每笔的 `start` 和 `up` 来自原生时钟，`receive`、`begin`、`sent`、`dispatched`、`done`、`ackAt` 是页面时钟。`clock` 记录测量前短往返以及观察开始和结束时的校准。`saveClock` 单独校准页面和 Rust，`command` 依次记录进入、阻塞工作线程开始、目录就绪、开始写入和返回前的时间。`diskUs` 仅含原生原子替换，`rustUs` 包含恢复前缀，`ackMs` 从整笔事件到撤帧确认，不能当作跟笔延迟。应用内存用平台物理占用或 PSS，渲染进程由主机独立采样。长测前保证专用模拟器没有其他网页活动。
- 从当前目录执行 `python3 timeline.py "$INK_OUT/runs/sim/latency-编号/report.json"`，`INK_OUT` 指仓库根目录下的 `output/ink-mobile`。同目录会生成 `timeline.json`。页面只保留最近八轮明细，驱动从本次进度文件中重建整段记录并核对重叠区间。`report.json` 中的 `result.retained` 为页面最终保留的轮数，`result.rounds` 是电脑汇总后的完整记录。过程采样文件位于 `memory/设备-编号/renderer.jsonl`。采样缺失或进程被替换不能当成内存下降。明细只保留每轮每层前 64 个长间隔。完整判据与反例见[复验记录](/docs/tasks/whiteboard-pdf-ink/latency.md)。

- `timeline.json` 的 `costs.ms` 按笔汇总，`slowSave` 和 `slowAck` 分开列最慢的一笔。`toRust` 与 `toPage` 各有 `storageError` 估计误差，`upToPage`、`toPlugin` 与 `ackReturn` 各有 `nativeError` 估计误差。小于误差的差值可能出现负数。
- Android 的 `platform.callbacks` 与 `platform.gaps` 一一对应，分别看回调入口间隔、主线程 CPU、上一回调耗时、两次回调相对帧时间的迟到量。`finishMs` 是含最后一批采样及整笔发送的回调耗时。页面长间隔对齐原生后再与保存区间比较。

### 核对长测明细

汇总前核对 `completed` 与回收轮数、笔的顺序、接纳数和直送预览覆盖。缺少主机回收的轮次时，仅凭页面的 `ready` 不能还原长测。`fullMemoryWindows` 只计完整五分钟，尾窗仍保留在 `memoryMiB`。查 `rendererSamples`、`unavailable` 和 `restarted` 后再比较渲染进程。

`gapsDuringSave` 统计和页面保存全程有交集的长间隔，其中还与原生长间隔重合的记入 `matchedDuringSave`。`gapsDuringFileWrite` 单独统计与 Rust 文件写入区间在校时误差内仍相交的长间隔。三个指标均受长间隔明细上限影响，时间重合不能证明写盘导致停顿。

### iPad 模拟器在用堆复核

分配器报告的块数持续上升时，另起诊断轮。只在专用模拟器用以下前缀启动 Lab。iOS 真机不编译枚举代码。测时组和试写组不设置该变量。

```sh
SIMCTL_CHILD_TAU_INK_LIVE_RANGES=1 python3 trial.py sim --case allocations --view-preview --no-snapshot
SIMCTL_CHILD_TAU_INK_LIVE_RANGES=1 python3 latency.py sim --variant aligned --lean --view-preview --schedule --prefer-clone --seconds 900
```

分别查 `result.readings` 与每轮的 `platform`。`heapBlocks`、`heapKiB` 来自分配器统计，`liveRanges`、`liveKiB` 来自同进程各分配区的在用范围计数与大小合计，后者不读取分配内容或输出地址。缺字段表示未启用或未取得完整枚举，不能按零计算。枚举非原子，会改变驻留和耗时。用 `timeline.py` 查看 `memoryMiB.live`，另用关闭诊断的构建运行条件复核物理占用和帧间隔。

### Android 普通笔首帧

在同一构建上先测原生短笔。将下列命令反向再跑一次，安装、应用冷启动和首笔均保留。手机要先按[同版本真机短测](#同版本真机短测)检查空闲与试写区，用 `handset` 替换 `android`。真机不注入手势、不截屏。

```sh
python3 trial.py android --case soak --seconds 6 --no-snapshot
python3 trial.py android --case soak --seconds 6 --no-snapshot --observe
```

30 秒以内的 Android 原生普通笔回放在报告旁生成 `startup.json`。附加的窗口与线程观察只允许 5 到 12 秒、单台 Android。原生在主线程固定帧记录，后台读取进程 PSS 和编码回执，读完才返回。`pssMs` 首项是启测，其后对应各次检查点。内存读取和帧快照分列，采样返回之后才提交首笔。

- 以 `watch.clockMs` 为零点。`offsetMs` 中的 `firstCallback` 是首次进入显示回调，`started` 是原生开始这笔回放，`batch` 是处理完首批点，`drawn` 是首次在原生视图中绘制该笔后取样。前两项顺序可以不同。
- `vsync` 是绘制对应的刷新时间，`windowCompletedMs` 只在同一时间戳能唯一配对时记录。窗口完成不等同于屏幕实际出光。缺少窗口信息时该值为空。核对原报告中 `result.end.windowFrames` 的丢通知和索引信息。
- `longGapsMs` 和 `pageGapsMs` 分别是原生与页面的前 64 个长间隔。页面申请回放的 `pageRequestMs` 和页面间隔使用短测结束后的三次往返校准，比较时考虑 `clockErrorMs`。停顿在起笔前已经开始时，不能把整段计为手写耗时。

### Android 回执和显示间隔

用同一构建逐组执行。第三组在书写期间重绘额外的密集页。每组约七次长划。用各自的 `report.json` 运行 `timeline.py`。

```sh
python3 latency.py android --variant aligned --lean --view-preview --schedule
python3 latency.py android --variant aligned --lean --view-preview --schedule --observe
python3 latency.py android --variant aligned --lean --view-preview --schedule --observe --pressure render
```

- `--observe` 适用于 Android 模拟器和已选手机。默认关闭。它在页面、原生主线程和一个独立后台线程各设一个 16 ms 计时器。逾期至少 16 ms 才记录从到期至实际执行的区间。后台线程也收集窗口帧统计。额外调度会影响测量，不与关闭计时的组混算。
- `windowFrames.beforeGaps` 只匹配与原生长间隔起点具有相同 VSYNC 时间戳的窗口帧。`priorFrames` 另看时间戳更早的最近一张已收窗口帧，计划起点加总耗时仍晚于间隔起点才算重叠。每轮最多索引 2,048 帧、保留前 64 个长间隔。核对未索引、系统丢通知、未匹配和超出明细上限各项。重叠帧的慢阶段不保证发生在重叠区间内。
- `windowFrames.count` 和各阶段统计按收到的通知计算。先看 `index` 中的独立时间戳、内容相同的重复通知、同一时间戳下的冲突通知、无时间戳和超出索引上限五项。总和须等于通知数。`ambiguous` 为有冲突的时间戳数，这些时刻不配对。系统漏报另计在 `dropped`。
- Android 单组另加 `--catch-up`，以显示回调到达时刻为合成回放的截止点。默认按帧时间投递。分别看 `delivery.dueToSendMs`（每点到期到发包）、`dueToDrawMs`（到页面绘制返回）和 `completedMs`（按包从发出计时）。合批仍按原始输入的每个点核算。跨时钟看 `clockErrorMs`，这些数字均不代表物理笔尖到屏幕的延迟。
- `costs.pulses.longFrameOverlap` 按计时器组合统计与页面长间隔相交的次数。`slowReturns` 记录扣除校准误差仍超过 16 ms 的 Rust 返回至页面区间。`none` 仅表示未匹配到逾期区间。查看 `windowFrames.dropped` 和各阶段有效样本数 `n`，再比较 `over16`（至少 16.667 ms）及 `over49`（至少 49.9 ms）。各窗口阶段可能重叠。
- `resumeWorker` 为写入结束到 Rust 异步任务重新运行，`dispatchReturn` 为此后直到页面处理结果。Android 笔迹确认另拆分为 `ackToRust`、`rustToPlugin`、`toMain`、`apply`、`pluginToRust` 和 `rustToPage`。跨两个原生时钟的估计需要合计两次校准误差。

### 高负载显示和原生分配

两台专用模拟器上用相同构建。开始前结束同一目标上的其他实验，保留应用和系统的显示刷新设置。长测用两个终端分别运行 `sim` 和 `android`，结束后再换组。默认每个命令会重开合成稿检查字节。

```sh
python3 latency.py sim android --install --compare-schedule
python3 latency.py sim --variant aligned --seconds 900
python3 latency.py sim --variant aligned --seconds 900 --lean
python3 trial.py sim android --case recovery --lean
python3 trial.py sim android --case sampleSwitch --no-snapshot
python3 trial.py sim android --case allocations --no-snapshot
python3 trial.py sim android --case allocations --view-preview --no-snapshot
python3 latency.py sim android --compare-schedule --lean --view-preview
python3 handoff.py sim --schedule
python3 handoff.py android --schedule
```

- `--compare-schedule` 分别复现六包一起抵达、另一页密集绘制、平稳输入，每组轮换三对。单跑可用 `--variant aligned --pressure burst`、`--pressure render` 或 `--pressure none`，加 `--schedule` 开启迟到预览合并。`delivery` 按原始包统计到达、开始处理、发完绘制调用的估计间隔。`queueMs` 是进入页面到实际消费的时间，`afterReleaseMs` 从解除受控积压或绘制竞争算到绘制调用返回，两者均使用页面时钟。`transit` 按实际绘制统计，每次合并只取最新一包。时间对齐误差和显示回调间隔单独保留。
- `--lean` 直接交付后仅保留待确认编号，合成稿按版本读取已提交的文件前缀。`--case recovery --lean` 覆盖提交前中断、重试、拒绝旧版本和撤销分叉。`timeline.py` 的 5 分钟窗口保留末尾不足 5 分钟的采样，比较时分开列出。
- `--case allocations` 在同一进程分别测空调用、合成文件读写和不同分批的预览。`--view-preview` 只对隔离回放的合成几何开启 WebView 直送。`latency.py` 的预置背景组与 `handoff.py --schedule` 可以加上同一选项，完整笔画、取消和确认保持原通道。Android 在连接时声明紧凑提交，将等长的原始点与滤波点依次按小端 Float32 编码，页面分开解码并以 Wasm 核对后接纳。
- `handoff.py --schedule` 仅用于录制交接。核对同目录的 `colors.json`、帧数和异常位置，保留判读依据后删除临时录像。

阶段验收只在专项快测通过后启动。使用同一份合成稿和已安装的候选构建，两个终端各跑一端。等待重开后，分别对两端回执执行 `timeline.py`。iPad 模拟器加 `--prefer-clone`，从汇总的 `cloned` 核对实际命中。

```sh
python3 latency.py sim --variant aligned --lean --view-preview --schedule --prefer-clone --seconds 900
python3 latency.py android --variant aligned --lean --view-preview --schedule --seconds 900
```

## 试写

等宽笔在普通试写中新落下的笔使用方向自适应滤波。使用触控笔时，若快速短直线在滤波后明显缩短或末端落在笔尖以外，抬笔时沿用原采样位置，宽度仍然固定。已有笔按各自保存的参数重画。包含新旧笔型的试写稿使用已有的逐笔参数格式，旧版实验室可能无法打开。

「白板」打开书写稿。顶部「签名」「公式」「折线」「叠色」「切口」分别打开自己的样例页，修改会分开保存。点「白板」或再点当前样例返回原稿。保存失败时留在当前画面，点「重试保存」成功后再切换。重启后回到主书写稿。

选择「压感笔」后，底部下拉框可选「线性」「柔和」或「自然」。选「自然」可试用慢写平滑、受扰折钩跟随、连续提按和轻压收锋，仅影响新写的压感笔，已写笔迹重开后保留原笔型。重新启动会退出「自然」，需要时再选。画笔工具下的线宽和压力调整只改变新笔。iOS、Android 原生与 WebView 在笔刚抬起后的 350 ms 内忽略画板上新落下的手指。开启「仅用笔」后，原生与 WebView 均只接受笔，手指仍能操作工具栏。轻点底部的「原生预览」可切换 WebView 对照。局部橡皮只擦走经过的部分，整笔橡皮移除命中的整笔。保持接触越出画板再回来时，两段分别生效，可以一次撤销。系统取消的手势不提交。白板点阵默认关闭，点标题行的点阵按钮切换。

选橡皮后滑杆调节直径，两种橡皮分别记住本次会话的设置。选「套索」后可以点一笔、圈选多笔或拖动选框。点「加选」或「减选」后再点按或圈画，只调整一次选区。再按同一按钮可取消。拖动时选框跟随整组笔迹，部分移出画板也不会缩小。取消会回到原位，松手后仍保留选区。选中时点色块直接改色，调宽后松手提交，点「恢复切口」恢复选中笔迹的局部擦除。每次修改均可撤销。整笔删除用撤销恢复。

### 本机保存和旧稿

「自然」新笔使用实验模式 14，已有笔迹仍按各自保存的参数重放，包括上版的模式 13。旧样本中的统一配置沿用 `tau-ink-lab/1`，逐笔参数沿用 `tau-ink-lab/2`，旧读者可能无法识别混合笔型。

白板、试写 A 和 B、五个样例以及两张练习纸在 `handwriting.sqlite` 中分别保存。首次打开某一页且库里还没有该页时，Lab 才读取对应的旧 JSON，编辑保存后以库中的版本为准，旧文件原样保留。遇到未知旧字段、损坏记录或不支持的版本时停止打开该稿。不要用旧包覆盖安装，旧包只会看见旧文件，无法显示最近的编辑。

「已存于本机」表示该页已写入原生库。保存过程中退出，重新打开对应页时会尝试恢复已在 WebView 暂存成功的编辑。仍在落笔、暂存事务尚未完成或系统已经清除了 WebView 数据时不能保证恢复。提示空间不足时先腾出空间，保留当前页面，再点「重试保存」。撤销栈只在本次编辑期间可用。

点「互编」可通过 `.tauink` 文件或复制文本与桌面离线实验页往返。[互编步骤与冲突处理](/docs/tasks/whiteboard-pdf-ink/laboratory.md#跨端互编)说明哪些稿可以返回原页。不要在未完成保存时降级或清除应用数据。

普通自动回放继续用各自的合成文件。按上文构建并启动专用模拟器后执行 `python3 trial.py sim android --install --case journal --no-snapshot`。脚本使用独立的 IndexedDB 和 `fixture-ink.sqlite`，自动重启核对三页回执，再复核积压编辑的恢复。密集页使用 `--case journalDense`。不要把测试库当作手写稿备份。[模块与复跑](/docs/tasks/whiteboard-pdf-ink/journal.md#验证和局限)列出完整步骤。

## 练习纸与页角定位

「PDF」打开随包的合成数学练习纸。01 与 02 分别保存批注，可逆时针旋转，切换 1、1.5、2 倍，放大后轻点「平移」拖动页面。再次轻点「平移」继续写。白板与 PDF 页的批注各自保存。普通试写只允许内置两页，不能打开个人文件。写入失败时保留当前画面、提示未保存，在重试成功前无法切到其他页。退出进程可能丢失未保存的改动。

```sh
python3 trial.py sim android --case pdf
python3 system_input.py sim --tool pdf
python3 system_input.py android --tool pdf --zoom 1.5
```

`pdf` 检查原生实际渲染的裁切框与四角、页码隔离、手势中途翻页及旋转缩放。系统驱动按独立的页角比例验证四个方向，放大时选可见区内的四个点。`fixtures/worksheet.pdf` 作为固定输入随包构建。要重建样本，使用带 ReportLab 4.4.10 和 pypdf 6.21.4 的 Python 运行 `fixtures/workbook.py`，再用 `pdftoppm -cropbox` 核对两页。

## 三端交换

先在仓库根目录运行 `node docs/tasks/whiteboard-pdf-ink/lab/run.mjs --lab`，再回此目录。需要 Chrome 与 Playwright CLI。可用 `PWCLI` 设置命令所在路径。依次执行 `python3 build.py sim android`、`python3 relay.py sim --install`。有授权的真机可把 `sim` 换为 `ipad`。驱动只在本机回环地址短暂提供离线实验页，通过实际桌面导入导出操作传递文件。等宽和合成压力各跑一轮，Android 和来源端都要冷启动重读。桌面证据放在 `output/playwright/ink-<类型>-<编号>/`，移动端保存每步的 `fixture.json` 与命中结果。这条链路验证文件交换，不接入增量同步。

### 在白板与 PDF 互改推导

用当前分支重建离线实验页与两端应用，运行 `python3 relay.py sim --install --study`。用 `python3 relay.py sim --steady` 可将公式改成慢写降噪候选，保留下划线作为旧笔对照。`python3 relay.py sim --fine` 改用细线候选并检查混排版本，`--directional` 使用轻压收笔候选。每个宿主分别使用等宽和合成压力下划线。桌面以 Chrome 导入批注层，擦掉指定片段再撤销重做。Android 通过相同手势处理函数移动公式、撤销重做并重开，iPad 模拟器收到结果后重开。在 PDF 侧还要切到相邻页再回来，验证原页身份、相邻页与白板文件不受影响。跨设备只传隔离样本，不打开个人 PDF。桌面取证目录的 `original.json`、`cut.json`、`moved.json` 与 `costs.json` 依次对应原稿、切除、位移和独立 Yjs 成本实验。

## 检查路径

```sh
node --test web/pointer.test.mjs web/preview.test.mjs
python3 trial.py sim android --case legibility
python3 trial.py sim android --case legibility --steady
python3 trial.py sim android --case legibility --fine
python3 trial.py sim android --case legibility --directional
python3 trial.py sim android --case brushes
python3 trial.py sim android --case edge
python3 trial.py sim android --case burst
python3 trial.py sim android --case arbitration
python3 trial.py sim android --case fault
python3 trial.py sim android --case recovery
python3 trial.py sim android --case reconnect
python3 trial.py sim android --case volume
python3 trial.py sim android --case erase
python3 trial.py sim android --case dense
python3 trial.py sim --case limits
python3 layers.py sim
python3 handoff.py sim --frames 2
python3 handoff.py android --page
python3 handoff.py sim --patch --dense
python3 handoff.py android --patch --dense --measure
python3 handoff.py sim --tiles --diagonal --dense
python3 trial.py sim android --case viewport --theme dark
python3 contour.py
python3 contour.py --caps
python3 contour.py --tiles
python3 handoff.py sim --tiles --repeat
python3 preview_series.py
python3 preview_series.py --record
python3 system_input.py sim
python3 system_input.py android
python3 system_input.py sim --tool erase
python3 system_input.py sim --tool web-pairs
python3 system_input.py android --tool remove
```

- `boot` 为冷启动探针。`input` 在平台采样后送入点与短划，`edge` 覆盖分批边界，`burst` 在页面回执前连续写入，专用模拟器还核对合并后的最后一份诊断快照，`arbitration` 模拟触点归属，`fault` 检验坏数据和恢复，`erase` 检查密集切口、空擦、整笔移除、单点清理、越界回入时的分段预览和提交、历史及重开。
- `legibility` 用合成笔画写三行，依次是原轨迹、默认平滑及同样的采样点放慢一倍。每行核对负号、小数点、竖钩、直角、根号、上标及荧光往返和叠画。命令输出 `ready` 表明报告已收回，`result.needsReview` 为真时必须查未覆盖的位置和局部图，不能判为笔形通过。批次加速输入不参加计时。传 `--candidate` 或 `--steady` 用折返候选或慢写降噪候选替换第三行，速度与第一行相同，任一独立检查位置没有墨就中止。`--fine` 保留第一行原轨迹，改用慢写与细线候选对照第二、三行，右端增加线宽 2 的菱形。普通试写的默认参数不变。
- `sampleSwitch` 只在专用模拟器上运行，使用独立的合成稿与样例副本。验证跨样例修改、返回白板、保存中断后拒绝切换、重试及冷启动重开。
- `reconnect` 仅专用模拟器。保留一笔已保存但待撤帧、一笔未抬起的输入，重载 WebView。检查第一笔只恢复一次、旧预览释放、旧页面迟到的写入被拒绝，并在新页面写一笔再往返样例。紧接着跑 `resume` 应恢复两笔。普通启动若提示「重载前有笔迹未确认」，只对照已保存版本，原生撤帧数不能证明落盘。
- `recovery` 在替换前分别中断单独一次写入、连续写入的第一份与最后一份。检查画面、已提交文件、换页限制、重试与冷启动。三次写入失败均来自故障注入。`--lean` 另验基于文件前缀的增量写入与样例隔离。
- `volume` 使用仅对自动回放开放的 `fixtures/practice.pdf`。本机渲染 100 页并解出每页校验格，前十页分别存 100 笔，第 100 页存 1,000 笔，核对页内擦除和撤销，再自动冷启动抽查。可用与双页样本相同的 Python 环境运行 `fixtures/volume.py` 重建。
- `dense` 按空板、240 笔和 800 笔分别预热后测三轮，每轮连续五笔。`limits` 校验实验室内部的笔数、采点边界，不代表正式数据库容量。`layers.py` 需要 Pillow，对比合成卡片前后、原生暂画及确认画面的内外采样区。
- `contour.py` 用桌面 Chrome 逐像素比较分块预览和整笔落定，依赖上面的离线构建与 Playwright CLI。核查三档缩放、逐点和不同分批、往返及原地密集绕圈。查看 `output/playwright/ink-contour-*/result.json` 的 `deltaPixels`（透明度偏差大于 2 的像素数）、`maxDelta` 和 `flattened`（已达到路径容量上限的分块数）。抗锯齿结果依浏览器而异。加 `--caps` 则另查首尾减压，在三档倍率和两种像素位置对照内圈是否封闭。每行依次为倍率、模式、压力响应、闭合失败数、误封数和两类总数。另传 `--tiles` 检查不同方向笔迹的暂存底图、填充量、边缘和取消还原。
- `viewport` 只在专用模拟器使用。分别在白板与 PDF 已有墨迹上分批画线并原路折返，取横截面查接缝。取消、旋转放大、切页并返回后，核对整幅墨层像素、两份文件和待确认笔数。为避免影响计时，这些读取单独运行。
- `handoff.py` 需要 FFmpeg 和 ffprobe，仅支持专用 `sim` 与 `android`。录制前五行各一笔、第六行两笔相同的黄色荧光线。在 `--frames 2`（默认）、`1`、`0` 下分别等待两次、一次或不等待页面刷新就请原生撤下暂画。`--page` 试验单层绘制，原生照常采样，按帧把新点交到页面暂画。`--patch` 在同一层只恢复并重画上次暂画覆盖的区域，`--dense` 放入 800 笔背景，`--measure` 关闭录制与截图只计时。`--diagonal` 改用 240 Hz 长斜笔，首笔折返。`--tiles` 按原生已算出的几何分批更新，只恢复覆盖的分块，与 `--patch` 二选一。可加 `--repeat` 让同一进程连续回放四轮密集长斜笔，在同样的保存路径上比较应用内存。每组交替三轮，取本次 `colors.json` 和出现异常时的 `transition.png`，结合[判据](/docs/tasks/whiteboard-pdf-ink/quality.md)核对。回执成功表示可分析，仍要看变深或变空的帧。
- `system_input.py` 仅操作专用模拟器，用 XCUITest 和 ADB 从系统产生触摸，`--tool` 可选 `pen`、`erase` 或 `remove`。iPad 模拟器的 `web-pairs` 会切到 WebView 连续双击六组，分别核对按下、抬起、保存和冷启动。校验应用内接纳、撤帧、保存和读回。笔压、掌触硬件与真实笔尖延迟不在模拟器结论内。
- `python3 trial.py sim --case soak --seconds 1800` 在前台持续回放，建议先用 10 秒试跑。默认由系统显示回调推进，传 `--driver web` 可对比逐批跨 WebView 传入样本的开销。`python3 lifecycle.py android --seconds 1800` 还会在专用模拟器中退后台并回到前台，结束后重新启动并检查文件，目标可换 `sim`。独立应用测量时保持亮屏，完成、失败或心跳停止后解除。每 24 笔重读，报告记录本进程内存、温控和调度帧，后台进程与实际显示延迟不在统计内。
- 两台专用模拟器都装好当前构建后，在没有并发构建的环境执行 `preview_series.py`。它按空板、800 笔分组，串行跑两种长斜笔方案各三次。另加 `--record` 则只录制分块方案各三次。汇总在 `output/ink-mobile/timing-*.jsonl` 和 `clips-*.jsonl`，以 `run` 对应本次回执。接纳和次数由程序检查，录像仍需查每行 `darkerFrames` 和 `blankFrames`，计时结果不包含录制组。计时和录像都会改写模拟器的合成稿。
- 报告按 `runs/<设备>/<场景>-<编号>/report.json` 保存，另有 `evidence.png`。只接纳本次请求的编号。未收到回执、原稿元数据变化或期望不符就停止。失败时先检查该运行目录与 `diagnostics.json` 里的计数。手写内容留在设备上。
- 重复实验可省略 `--install`。结束时执行 `python3 simulators.py stop sim android`，不用擦除设备。

## 离线交接

在此目录执行 `python3 report.py`，生成仓库根目录下的 `output/ink-mobile/Tau-Ink-Evidence.html`。只汇总本地已有的独立自动化回执和合成画面，不连接设备。选择设备切换画面，轻点放大。长测分轮列出内存采样与帧统计，密集写入表取该设备最近一次完整结果。页面内可见每个场景的运行编号。失败收据保留在原目录，请结合排障记录判断；页面只收录已回收的有效场景。
