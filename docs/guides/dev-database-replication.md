# 增量数据库同步开发手册

本手册规定业务接入与提交前判据。协议、数据流和保全边界以 [增量复制架构](/docs/architecture/database-replication.md) 为准；SQL、迁移与生成步骤按 [数据库变更开发手册](db-change-manual.md) 执行。

## 1. 何时必须阅读

出现任一变化时，在写代码前检查本手册：

- 新增或修改 SQLite 表、列、索引、约束、永久触发器。
- 新增桌面或移动端数据库写入路径，包括插件、后台任务、维护入口和批量操作。
- 新增附件、封面、电子书原件或其他资源引用。
- 新增全文、向量、解析、统计等本机衍生队列。
- 开发或修改消费 `context.events`、`context.storage` 或实现 `SyncProvider` 的插件。

先盘点消费者、事务边界、原件来源和远端提交后的读取路径。逐项回答：哪些是跨设备事实，哪些可重建，哪些只属于本机；失败时原输入如何保留；同一远端输入重复到达是否改变结果。

## 2. 表与字段的接入步骤

1. 修改 `packages/db-schema/schema/main/*.sql`，同步修改相邻 `.replication.ts`。声明覆盖每张表，不依赖表名猜测分类。
2. 业务事实表使用默认事实范围；整数代理主键使用持久分配器与 `AUTOINCREMENT`。自然主键用 `identity: "natural"`，主键字段必须非空。依赖业务唯一键的整数地址表使用 `identity: "keyed"` 与 `identityKey`，不要把本机整数地址当跨设备身份。
3. 本机设置、捕获队列、事件日志、文件回执和缓存表声明 `scope: "local"`。可重建的表或列声明 `scope: "projection"` 或 `columnScopes`；不要将本机路径、索引状态和可重建计数当作事实同步。
4. 真正只追加的事实声明 `appendOnly: true`；有合法编辑、删除或撤销的业务不能使用该标记。
5. SQL 外键以实际约束为准；非 SQL 外键及弱引用使用 `references`。多态引用声明 `discriminator`、完整 `variants` 和 `required`，JSON 内引用使用 `jsonReferences` 或所属 codec 的引用端口。涉及持有的引用声明 `retains`，核对删除和编号重映射后的读取行为。UUID、分组字符串、来源计算种子与实体编号分别解释，不按字段名推断。
6. 将必须一起竞争的字段放进 `atomicGroups` 或同一 codec 字段组。例如文件地址与来源属性、标注所属书籍与定位、题型与题面及答案。不要把两个独立版本拼成不可用的业务状态。
7. 结构化正文、插件值和资源字段复用已有 codec，并核对 `references` 与保留根。新格式必须有明确的解码、校验、历史材料与失败行为；不能只传 JSON 字符串便认为引用和资源已接入。
8. 大字段和行快照交给共同存储端口处理：超过 1 MiB 的规范逻辑字段采用外置分片与摘要引用；超过 16 MiB 的行与快照必须通过既有分片、分页端口读取，不能当作单条消息传输；缺片或摘要错误不得推进应用水位。不要自行截断、拼接或把整份大材料经 IPC 传输，`rowSnapshot` 必须同时声明 `appendOnly: true`，且 codec 提供可验证的无损物理重建能力。
9. 按 Schema 手册更新两端迁移、校验脚本和 AI Schema 文档，依次执行 `pnpm db:schema:build`、`pnpm db:schema:check`、`pnpm db:schema:prepare`。使用真实结构验证新库与保数据升级，重复开库不能重复写入。

当前协议为 `protocolEpoch = 1`。同代次只允许可证明的增材演进：保留既有身份、字段类型、主键、原子组、codec、引用含义与 SQL 约束。向新增表扩展引用目录时，旧映射和要求保持不变；旧包须通过新规则的真实解码校验。删列、改主键含义或改变旧字段语义属于破坏性变化，必须按协议升级流程处理；不能通过改基线快照、清空队列或放开 `mainReplicationReleaseReady` 绕过检查。

`operation` 明细只属于本机，开库维护在历史日桶结算成功后滚动保留 90 天。跨设备热力图使用 `operation_daily_actor_counts` 的 `(date, actor_id)` 自然主键，每个 actor 只维护自己的桶，读取按日求和；新增活动写入须保留本机待结算标记。不得在永久触发器中更新同步日桶，桌面走受管连接维护，移动走 `capture::transaction`，年度查询前补结算。

## 3. 永久触发器与副作用审计

远端安装会核对计划与实际 SQL 副作用，即 `same_effects`。来源事务产生的同步事实已进入输入；回放时再次运行业务触发器可能新增事实、改变时间戳或重复扣减引用，导致整轮安装回滚。

会修改同步业务表的永久触发器必须使用安装守卫：

```sql
CREATE TRIGGER IF NOT EXISTS example_business_effect
AFTER UPDATE ON example_source
WHEN COALESCE((SELECT active FROM replica_install_context WHERE id='main'),0)=0
BEGIN
  -- 业务写入
END;
```

- 在 `.replication.ts` 中为永久触发器声明 `triggerRoles`，核对其全部写目标与间接触发链。
- 本机变化日志、插件事件等通知触发器只写 `scope: "local"` 表；按安装上下文区分本机写入与 `origin = 'sync'`，不能在通知触发器里修改同步事实。
- 投影触发器只维护已声明的本机读取状态，接受安装效果审计；不要靠关闭审计解决回放失败。
- 针对新触发器验证来源提交、远端安装、重复输入和失败回滚。提交成功后的通知错误不能撤回业务事实。

## 4. 双端写入与唤醒

桌面业务通过 `databaseModule.getDatabase` 取得受管主库连接，经既有命令执行器提交。资源、解析或网络准备在事务外完成；重新核对来源与连接后，在短事务内落库。禁止另开独立可写 `new Database()` 修改同步表；迁移候选、隔离规划和原生安装属于各自专用边界，不是业务入口。

移动端 Rust 凡修改同步表的写事务，显式使用 `crate::database::capture::transaction` 或 `transaction_with_behavior`。封装同时保存原生变更原件、提交事务并执行 `notify_committed` 唤醒。不要在接收 `rusqlite::Connection` 的业务 helper 中使用原生 `conn.transaction()`、`unchecked_transaction()` 或裸 `Transaction::new_unchecked`；这些会绕过捕获与实时唤醒。独立 SQL 写入使用既有 `MainConnection`，不要取出裸连接再写。

批量操作也必须等待每项真实事务完成，再累计成功和发布进度。事务失败保留该项及重试身份；异步删除、插件调用和资源准备不能被同步回调提前计为成功。换库、替换版本与连接失效的迟到结果不能写回新库。

改动后按实际签名检查所有调用方，并搜索原生事务入口；区分业务写入与仅供迁移、回放安装的受限裸连接。捕获失败必须使同一业务事务回滚，不能把数据保存成功却漏掉发件原件。

## 5. 附件与资源原件

先区分普通外链和需要保全的原件。普通资源字段通过 `isPersistentResourceUrl` 判断是否可直接保留地址，长期外链不进入原件下载和分块流程。临时签名、来源不明的地址和显式离线导入沿用原件准备与失败保护。已托管的原件保存 `tau-resource:<hash>` 引用，资源清单位于 `resource_blobs`，字节由资源轨道分块传输。不要把大二进制塞进普通业务列，或同步来源设备的绝对路径、下载缓存路径和临时 URL。

新增持有资源的业务必须同时完成：

1. 来源写入在事务外通过现有资源宿主准备不可变字节和清单，复核来源后提交引用。
2. codec／引用声明能从真实字段中发现 `resource_blobs` 依赖，跨设备编号变化不影响资源身份。
3. 检查 `retention-roots` 与所属存储的本机持有贡献者，覆盖当前值、未封存输入、历史、插件持有及在途文件使用。完整性未知时保留原件，不能向云端两阶段 GC 证明不存在的完整闭包。
4. 旧资料先保全原始行和原件，再转换地址；缺原件的历史来源不能下载今天的远端内容冒充原件。
5. 前端走 `resolveResource` 对应的现有宿主入口，处理离线、未下载、被本机跳过和原来源不可用。未到齐时保留占位和明确错误，不能把空内容当作已下载。

资源在后台上传，超过本机单文件阈值时按[增量复制架构](/docs/architecture/database-replication.md)等待确认。下载默认按需懒加载，可由本机 `resourceDownloadMode` 选择闲时配额内预同步。新增索引队列不能因收到远端书籍或附件记录，就主动下载整个资料库。电子书原件与封面缓存分开：原件是资源事实，解析生成的封面和章节索引属于可重建的本机数据。

## 6. 插件事件、KV 与同步提供方

`PluginEventOrigin` 区分 `app`、`plugin`、`sync`。按消费者的效果选择来源策略：

| 消费者                                                 | 来源处理                                                          |
| ------------------------------------------------------ | ----------------------------------------------------------------- |
| UI 刷新、查询失效、本地索引或投影                      | 响应全部来源，包括远端落地                                        |
| 自动化、通知、AI 自动加工、外部 Webhook 等一次性副作用 | 跳过 `event.origin.kind === "sync"`，避免多设备重复执行或乒乓写入 |
| 自身写入可能再次触发的插件                             | 同时按 SDK 的插件来源身份处理自身事件，保留其他插件的有效变更     |

订阅签名、筛选范围与授权按 [插件开发指南](plugin-development.md) 和 SDK 实际类型实现。`context.storage` 对应 `plugin_kv`，没有业务推送事件；跨端刷新用 `@tau/plugins/storage-observer` 的 `observePluginStorage`，随插件停用释放观察器，保留失败与重试状态。

同步提供方按能力发现。实时提供方实现可选 `listChanges` 与信号型 `watch`：监听只发唤醒信号，数据仍经 `listChanges` 和对象字节接口获取。宿主不能按插件 ID 硬编码，也不能把 WebSocket 推送另建为数据面。断线、重连、无监听能力与重复唤醒复用既有串行同步泵、游标和周期兜底。

调度配置只保存在本机安全登记中：`autoSyncEnabled`、`pollIntervalMs`、`syncOnForeground`、`resourceDownloadMode`。它们不随业务表、配对资料或插件 KV 同步；暂停自动网络仍保留本机写入捕获，改变调度不创建另一套协议。

## 7. 衍生队列与提交前自检

新增 FTS、Vec、电子书／PDF 解析、统计或其他衍生模块时：

1. 保留 `onDatabaseConnected` 的开库对账。
2. 订阅 `database:replica-committed`；优先复用桌面 `onReplicaTablesChanged`，严格按 `notice.tables` 过滤真实读取依赖，无关表不能触发重建。
3. 在提交后登记脏状态，由异步防抖、串行队列处理；执行中的新提交须在结束后补追。不能在同步回放事务内解析文件、调用模型或等待网络。
4. 执行前后核对原库、连接、存储位置和来源版本；迟到旧任务不能覆盖新文件索引。缺少原件时等待按需获取或本机文件回执，保留业务事实。
5. 投影不得改写已同步事实。需要按历史重算的模块，应保留算法版本和完整输入；例如闪卡新评分记录配置、来源时区与计算种子，学习步作为本机读取投影，重置／改期保存共同起点并保留评分历史。

提交前检查：

- [ ] 每张新表、每个新增引用与资源字段均有精确声明；本机字段不进入事实。
- [ ] 新旧库迁移保数据；SQL、生成物、双端迁移、校验脚本和 AI Schema 文档一致。
- [ ] 永久触发器写目标、安装守卫及 `triggerRoles` 一致；回放效果审计通过。
- [ ] 双端业务写入经过捕获边界；批量提交、回滚、实时唤醒与迟到结果符合原契约。
- [ ] 编号重映射、重复接收、冲突收敛、资源依赖和保留根经过相关行为验证。
- [ ] 插件来源过滤正确，KV 使用观察器，提供方只按能力接入。
- [ ] 衍生队列响应有关提交、忽略无关提交，异步任务不阻塞安装事务。
- [ ] 发布门禁、原始数据库样本和未完成产品验收的保留边界没有被验证脚本绕过。

```bash
pnpm db:schema:build
pnpm db:schema:check
pnpm db:schema:prepare
pnpm --filter desktop exec tsc --noEmit
pnpm --filter mobile exec tsc --noEmit
pnpm --filter mobile check:rust
pnpm check:database-boundaries
pnpm check:docs
```

按改动范围执行包级类型检查及现有复制 eval、移动捕获、业务回放与衍生队列测试。新增测试只覆盖具体契约回归，不断言文案、类名、常量清单或实现快照；具体投入规则见 [仓库约定](/AGENTS.md)。

改动捕获、规划、准入或会话准备时运行 `pnpm check:sync-performance`。在隔离夹具中对比不同规模的无关数据，核对访问行与页、依赖范围、旧候选拒绝和完整重放结果。平台专属的移动页桥、原生捕获与存储降级评测单独执行。

### 分代回放的容量与恢复验证

在仓库根目录运行下列命令。桌面端需要可供 Node 加载的 SQLite 原生依赖，移动端联调需要 Chrome 和移动 Rust 测试端口。两端各自生成隔离样本，按顺序运行以减少磁盘竞争。每增加 1 GiB 样本需有至少 8 GiB 可用空间，另留 2 GiB 余量。

```sh
TAU_LAYOUT_REPLAY_MIB=1024 pnpm --filter desktop exec vitest run --config vitest.eval.config.ts --maxWorkers=1 --no-file-parallelism src-electron/eval/replication/{deferred-upgrade,multigeneration}.eval.test.ts -t '大库分代回放|生产分代目录|大表新列'
TAU_LAYOUT_REPLAY_MIB=1024 TAU_MOBILE_LAYOUT_REPLAY=1 pnpm --filter desktop exec vitest run --config vitest.eval.config.ts src-electron/eval/replication/mobile-full-upgrade.eval.test.ts
```

结果写入 `output/multigeneration/`。对比相同样本和传输方式下的整库快照次数、累计快照字节、额外磁盘峰值和耗时。峰值按工作文件、主库日志及移动端规划存储采样，可能漏掉短时尖峰。累计快照字节不包含文件中转和日志写入。主库大样本使用本机留底分片，五代对照使用本机填充表，改写大表产生的 WAL 单独测量。移动端默认使用原生页桥，加 `TAU_FACT_PAGE_BENCH=0` 验证分片传输。去掉容量变量可在小样本中额外注入空间不足和收尾并发编辑。

### 业务大库的密集编辑与双端收敛

在 `output/replica-business/` 下新建独立目录，放入已关库、WAL 已合并的隔离验收副本。使用保留原始登记材料的结构 58 样本，库大小至少 1 GiB，捕获队列为空。参考样本包含 1,780 份段落文档和同一设备的 5,695 个已应用事件及发件记录。正文编号 1 到 49 和主页布局键 0 到 7 须存在。将 `TAU_LAYOUT_BUSINESS_DB` 设为副本的绝对路径，按顺序运行。

```sh
: "${TAU_LAYOUT_BUSINESS_DB:?请先指定隔离验收副本的绝对路径}"
export TAU_LAYOUT_BUSINESS_DB
cd apps/desktop
for suite in deferred-upgrade mobile-full-upgrade business-layout
do
  pnpm exec vitest run --config vitest.eval.config.ts "src-electron/eval/replication/$suite.eval.test.ts" -t '业务大库追赶|分代回放通过生产|分代升级后两台设备' || exit 1
done
```

桌面与移动验收分别生成 `desktop-peer.db` 和 `mobile-peer.db`，已有文件禁止覆盖。第三步在临时副本完成正文历史与资源准备，通过两端生产收件接口逆序、重复交换分叉后的发布帧，重开后核对事件、裁决、布局、正文语义、契约、检查点、字数、更新时间和解码后的历史版本。确认同目录 `convergence.json` 和 `output/multigeneration/` 中的耗时、保存及空间采样后，清理本次隔离目录。此验证覆盖本地双端协议，不包含真实云服务。

### Android 真机资源受限与中断恢复

对已授权的测试设备单独编译移动 Rust 测试程序。按设备 ABI 设置 NDK 工具链及 Cargo 链接器后，使用 `cargo test --manifest-path apps/mobile/src-tauri/Cargo.toml --lib --target aarch64-linux-android --no-run` 构建 arm64 产物。将可执行文件放入 `adb shell` 新建的私有临时目录，设置 `TMPDIR` 为该目录。仅限测试进程使用 `ulimit -d 65536` 约束数据段。测试至少留出 4 GiB 可用空间，避免填满设备、覆盖正式应用或清除其数据。

为本轮生成独立 UUID 并导出为 `TAU_UPGRADE_TRIAL`。每一步以独立进程设置 `TAU_UPGRADE_STEP`，调用同一条命令。

```sh
./runner --ignored --exact --nocapture database::replica_snapshot::pressure::device_upgrade_recovery
```

1. `seed` 建立约 1 GiB 的隔离库和首笔待确认编辑。
2. `full` 限制候选库页数，`memory` 限制 SQLite 堆。两次都须命中预期错误并保留原件。
3. `limited` 只在子进程中用 `trap '' 25` 和 `ulimit -f 16384` 限制单文件写入，核对未完成的快照已清理。
4. `interrupt` 在输出 `TAU_UPGRADE_EDIT_COMMITTED` 后仅对本次测试子进程发送 SIGKILL。确认进程已终止，再运行 `recover`。检查两笔编辑的分片摘要、整份快照摘要、主库及重建库完整性和临时快照回收。
5. 回收本次专用临时目录。此验证覆盖真机原生层。完整 Worker 回放、正文保存和双端对账使用上一节的业务验收库另测。数据段限额不等于 RSS 上限，单文件限额不代表全盘已满。

## 8. 隔离现场的只读历史审计

停止业务写入后，先导出一致的库副本，运行 `full-receiver-audit/run.mjs --physical` 生成物理对账证明，再把同一对文件与证明交给历史审计。审计前后文件哈希必须一致。

`--history-scoped` 保留真实全库的规模门槛；受控新建的小库使用 `--history-constructed`。新建库模式要求有效的物理证明，并将实际重放的当前文档数量与证明中的全部状态行对账，不跳过正文、历史或资源校验。它不能代替真实老库的规模验收。

```bash
node apps/desktop/src-electron/eval/replication/full-receiver-audit/run.mjs --physical source.db target.db physical-proof.json
node apps/desktop/src-electron/eval/replication/full-receiver-audit/run.mjs --history-constructed source.db target.db history-output physical-proof.json
```
