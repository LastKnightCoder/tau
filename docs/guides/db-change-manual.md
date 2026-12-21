# 数据库变更开发手册

修改主库结构或触发器前，先按 [增量同步接入手册](dev-database-replication.md) 核对表分类、复制策略、引用与回放守卫；SQL 生成通过不代替业务同步接入验证。

## 1. 确定变更与基线

1. 查看 `packages/db-schema/schema/main-version.json` 和目标表分片。
2. 新增表或索引必须使用 `IF NOT EXISTS`。仅当同步规则指纹不变时，才可沿用当前主库版本。事实表的普通索引也参与指纹计算，指纹变化时必须提升 `main-version.json`，以便已登记资料库按版本顺序追加规则。
3. 修改既有字段、主键、约束、索引定义或删除对象时，修改当前 SQL 并提升共享主库版本。
4. 实际结构变化必须提供保留数据的升级，并同时验证新库与已有库；不得以版本号拒绝代替升级，不删除真实开发库。
5. `pnpm db:schema:check` 同时将实际SQL与相邻同步声明编译为profile，对照 `packages/db-schema/schema/replication-baseline.json` 核对主库版本并判定纯加法／破坏性变更。破坏性变更必须提升 `schema/replication-version.json` 的 `protocolEpoch`；可空或常量默认值新列、新表只有保持旧身份、字段、原子组、codec、引用与SQL约束不变才允许同代次。如同一新代次仍能读取旧轨道，须在同一配置中显式列出compatibleReadEpochs；只允许更早的无重复代次，保留原规则与原包，不能借此跳过真实结构／codec核验。
6. 发布前若主库版本或同步规则指纹有变化，运行 `pnpm db:replication:baseline` 并提交更新后的基线，供下一次变更对照。该命令先核验旧基线、主库版本和协议代次，不能用更新快照绕过检查。
7. 开库协议与保留边界见 [桌面架构的数据基线门禁](/docs/architecture/desktop/data-baseline.md#数据基线门禁)。

桌面端和移动端共用的[加列计划](/packages/db-schema/schema/nullable-upgrade.generated.json)由 `pnpm db:schema:build` 自动生成，随 SQL 一起提交，禁止手填。`pnpm db:schema:check` 独立重算并检查产物是否过期。`pnpm db:replication:baseline` 在冻结前完成同一判断，保留复算所需的上版摘要和旧表定义。

同代次相邻版本在普通自增主键事实表末尾新增一个独立、无默认值的可空列时，检查构建输出的目标表、列及 `desktop` 标记。

- `step.desktop` 为 `true` 时，桌面端可在旧库通过运行时核验后局部升级。桌面迁移入口或其本地依赖摘要缺失或变化时，该标记为 `false`，桌面端执行完整迁移，移动端仍可使用计划。
- 两端完整迁移自动沿用已验证的加列清单，无须再手写相同的 ALTER。若产物为 `step: null`，须为本次变更提供完整迁移。若还有数据回填等迁移副作用，须保留相应迁移实现。

运行 `node --test scripts/db/__tests__/nullable-upgrade.test.mjs`，核对连续跨表加列的桌面局部升级与完整重放结果。验证跳版、无回执、超出处理预算及同名异构列，任何结构冲突都应在提交版本前拒绝。

按[移动端加列评测](/apps/desktop/src-electron/eval/replication/mobile-nullable-upgrade.eval.test.ts)对照完整升级结果，验证原生拒绝漏行、事务失败回滚、旧队列确认、首轮同步与冷重开。首轮及重开应命中核验回执，输入新事件只处理本次增量。保留完整升级路径。

## 2. 修改唯一 SQL 来源

1. 主库改 `packages/db-schema/schema/main/*.sql`，索引库改 `schema/index/*.sql`。
2. 新增分片时，在 `scripts/db/build-schema-bundles.mjs` 的对应分片清单登记。
3. 检查并更新 `scripts/db/check-schema-parity.mjs` 的表/索引数量及相关断言；数量不变时保留原常量。数量变化时脚本常量必须与 SQL 同一提交更新，禁止只改 SQL 不改校验脚本。
4. 表字段变化同步 `packages/ai/src/skills/internal/database-schema.md`，包括全字段及建表顺序；`apps/desktop/src/constants/internal-skills/__tests__/database-schema.test.ts` 对账二者，漂移即测试失败。
5. 必需的初始记录放共享 SQL 或现有初始化函数，不借历史升级函数写入。
   用户默认资料放 `schema/defaults/*.sql`，在相邻主库分片用 `-- @user-defaults defaults/<名称>.sql` 引入。构建器将其展开进普通 `main.sql`，同源生成的 `main-replica.sql` 保留相同结构并排除这些默认事实，供配对空候选安装远端基线。原生初始化函数中的默认事实也须遵循此边界；两种实际结构由 schema 验证对账，完整事实表为空由配对初始化契约验证。

## 3. 同步读写消费者

1. 桌面检查 `src-electron/main/modules/tables/` 的查询、写入和命令注册。
2. 移动检查 `src-tauri/src/database/` 的对应命令。
3. 删除字段时同时删除 INSERT 占位值、绑定参数、测试夹具及相关类型，不仅删除 DDL。
4. 删除历史转换前记录消费者与保留边界，清零调用后删除实现、测试与导出。
5. `schema_meta` 的版本和指纹由建库事务维护；`migration_meta` 的当前实体编号序列保留。
6. 新增独立整数 `id` 主键使用 `AUTOINCREMENT`；手工分配入口必须读取持久自增序列，执行已提交的创建、删除、关闭连接与重开后再次创建，确认编号不复用。编号升级核验按 [整数实体编号](/docs/architecture/desktop/data-baseline.md#整数实体编号) 执行。

## 4. 索引库变更

1. 全文表变化检查桌面 `main-content-index-db.ts` 和移动 `migrator.rs`、`index_db.rs` 的重建路径。
2. 向量表继续由 `index/20_vec_template.sql` 按维度创建，不直接写入固定维度。
3. 模型指纹或维度变化后，确认索引状态能经过 `pending → building → ready/failed`；索引可重建机制不随历史主库升级链删除。

## 5. 验证

```bash
pnpm db:schema:build
pnpm db:schema:check
pnpm db:schema:prepare
pnpm --filter desktop exec tsc --noEmit
pnpm --filter mobile check:rust
pnpm check:docs
```

按改动范围运行两端行为测试与构建，并核验：

- 新库具有当前结构、版本与必要初始记录，重复打开不重复写入。
- 当前库正常读写，系统分组、日记标签、日历和回收流程仍可工作。
- 无版本、旧版本及不同版本标记均不阻止开库；成功后标记统一为当前版本，已有业务记录保留。
- 建库失败时结构与版本标记同事务回滚。
- Schema 文档对账、当前 FSRS 调度、正文显式连接及涉及的业务写入测试通过。
