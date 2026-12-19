# 移动端验证工具

本目录只承载测试驱动、插件样例与断言，不属于生产宿主。访问本应用源码使用 `@/`，本目录入口使用 `@validation/`；插件作者工程只能依赖公开 SDK。

- [ink/](ink/README.md) 使用独立 Tauri 包验证手写、原生与页面交接、模拟器触摸和持续回放，使用专用沙箱。
- `host/`：在正常 AppShell 中操作独立验证应用的真实安装、页面、编辑器和数据库，仅由 `plugin-validation` / `plugin-center-validation` 模式加载。
- `ai/`：独立的 pi-ai / pi-agent-core 浏览器打包、协议流和本机工具循环验证，使用 `pnpm --filter mobile validate:ai` 运行，不接入生产入口。
- 测试报告和临时产物放仓库 `output/`。模拟器仅使用专用应用标识，不清理正式应用数据。
- `plugin-validation` 可显式设置 `TAU_PLUGIN_VALIDATION_SOURCE_URL` 从测试服务读取包清单，更新插件后只需重新安装包，无需为测试数据重编译原生应用；每份下载仍校验指定大小与摘要。未设置时读取构建时的验证清单，失败不静默回退。
- 同一模式设置 `TAU_PLUGIN_VALIDATION_SUITE=replication-guard` 与内容为 `[]` 的 `TAU_PLUGIN_VALIDATION_SOURCES` 文件，可在专用原生应用中验证正式登记拒绝不改写复制材料、普通正文创建与进程重开保全。结果仍写入 `validation.host/report`；该场景不启用同步，不作为正向配对或全库同步证明。
- `replication-application` 套件只用于 `com.txiong.tau-replica-acceptance` 专用应用的健康新库。`TAU_REPLICA_APPLICATION_URL` 指向本机字节及报告服务，`TAU_PLUGIN_VALIDATION_SOURCES` 提供由 `host/byte-provider.ts` 打出的正常插件包；本机配置将该插件设为当前同步服务。来源库命名 `source.db`，另一模拟器从 `data.db` 通过普通配对表单加入为 `paired.db`。驱动操作普通启停、配对、切库和正文页面；报告写控制服务，不往用户事实表混入测试报告。只在该套件的构建装配中显式接纳全部已分类声明，忽略待裁决旧材料与发布许可；生产构建及 `replication-guard` 仍使用原门禁，正文、引用、迁移和队列保护保持。健康构造库通过不能证明真实全库或正式发布已就绪。
- 原生 iOS 正向套件使用 Xcode 的本地运行签名（`tauri ios build --debug --target aarch64-sim --ci`），保留模拟器应用身份以访问 Keychain；不使用 `--no-sign`，也不手工向代码签名添加真机 entitlement。该流程不需要正式发行签名或公证。

普通构建必须不包含样例正文、具体验证插件 ID 和自动执行器。验证工具可以知道样例插件；生产运行时只能消费插件声明，不能按具体插件 ID 分支。
