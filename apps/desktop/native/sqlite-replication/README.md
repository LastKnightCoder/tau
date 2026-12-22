# SQLite 复制端口

`native-port-napi.cpp`、`native-port.hpp.inc`、`image-pages.c` 与 `tau-snapshot.cpp` 为桌面正式 SQLite 补丁的源码。端口附着在已有 `better-sqlite3` 连接，提供 Session 捕获、变化检查、应用核验、只读依赖采集与快照令牌；合并规则归共用 TypeScript 内核。

`imagePages` 只从主库已建立的读事务按页读取映像，调用方提供起始页号和整页缓冲区。原生端口使用随依赖编译的 SQLite Pager，升级 SQLite 时须对照 `sqlite3_serialize` 核对页读取语义。

`copyFactTable` 只在来源事务和独立的私有镜像事务内复制单表。调用方按已核验的事实范围选择整表复制或逐行过滤。含本机原件的表保留过滤，间接引用表仅在每个现存主键均有事实绑定时整表复制。复制失败由外层事务回滚并丢弃镜像。

`snapshot` 在工作线程为一次批量规划打开私有连接。底层固定独立的 SQLite 只读事务，通过 `imagePages` 按需获取包含 WAL 的页面。私有连接使用内存日志并关闭脏页溢写，只允许在事务中试算后回滚。虚拟文件系统拒绝写盘和截断，关闭连接时一并释放读取快照。该端口不对插件或传输层开放。

内部事实捕获与设备事务增量使用两个独立 Session。设备边界可在事实捕获之前开启、在其结束之后取得净变化；保存点回滚不留下失败行，关闭其中一个不会提前关闭另一个。它用于同一设备规划缓存与原生 CAS 的变化提交，不是提供方可以调用的远端 SQL 接口。

`applyCaptured` 仅还原本机原始捕获，要求外层事务，在SQLite应用变化期间暂停SQL触发器并恢复原设置，包括应用失败的路径。来源触发器结果已在原changeset内，不能重复执行导致本机回执冲突；调用方须提供完整物理依赖。普通 `apply` 及远端逻辑事件的安装继续执行既有作用域和副作用核验。这一端口不接受提供方直接交付的变化包。

`applyInverseCaptured` 在隔离副本的外层事务中逆向应用本机原件，与 `applyCaptured` 共用触发器和外键副作用边界。两者均可接收完整字节或同步读取回调。流式调用方在外层事务提交前核对总长度和摘要，读取异常沿原调用返回并使事务回滚。`restoreInsertRowid` 在追加捕获批次后恢复业务 SQL 的有符号 64 位插入编号，避免队列写入改变调用方的编号回执。

内部 `watchCommit` 使用 commit／rollback hook 唤醒事件循环，不在 SQLite 执行中运行 JavaScript，也不把 commit hook 视为成功证明。驱动在连接空闲且没有事务时读取 TEMP 通知回执，保存点和外层回滚自动撤回对应通知；通知只作本机派生失效，不参与复制或耐久恢复。回调由驱动保留，原生只持弱引用；唤醒句柄不阻止进程退出，关库取消回调并释放句柄。

## 开发

修改原生源码后，先按 `pnpm patch better-sqlite3@13.2.0 --ignore-existing` 取得干净的编辑目录，再执行：

```powershell
node scripts/sqlite-replication-source.mjs <编辑目录>
pnpm --config.ignoreScripts=true --config.verifyDepsBeforeRun=false patch-commit <编辑目录>
node scripts/ensure-desktop-sqlite.mjs --force --electron
```

提交 canonical 源码、生成的 `patches/better-sqlite3@13.2.0.patch`、workspace 补丁配置与 lockfile。`ensure-desktop-sqlite` 会核对已安装源码与 canonical 文件，编译 Node-API 二进制并经普通模块加载路径核验 Session、BLOB、有符号 64 位整数与提交唤醒；`--electron` 使用同一二进制检查 Electron。不能只改隔离实验输出或只改补丁副本。

桌面 `rebuild` 调用同一构建入口。协作服务器的独立 SQLite 版本不受此命令重编译。打包后的模块位置与可加载性由 `apps/desktop/scripts/verify-native-runtime.mjs` 另外核验，开发端通过不代表打包已通过。

接收必须经过正式复制存储核验和短事务提交，不能让提供方调用原生 apply 或在持有写锁时等待网络。事务、身份与传输边界见 [复制架构](/docs/architecture/database-replication.md)。
