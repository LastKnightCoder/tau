# macOS 桌面小组件技术探索

2027-01-01 · [Tau #15](https://github.com/LastKnightCoder/tau/issues/15) · macOS 26.5.1（Apple 芯片）· Xcode 26.2 · Electron 43.1.1 · electron-builder 26.8.1

**官网分发的 Electron 应用可以内嵌原生 WidgetKit 扩展。** 独立验证包完成了签名、公证、安装、桌面刷新和点击唤起。验证到此结束，仅保留这份记录。正式 Tau 没有接入小组件，实验没有读写真实资料库。

## 验证结果

| 场景         | 实际观察                                                                                                                                                                     |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 分架构打包   | arm64 和 x86_64 的宿主、原生桥和扩展架构一致。两份应用均通过 Developer ID 签名校验、Apple 公证、附票校验和 Gatekeeper 检查。                                                 |
| 安装与替换   | 将 Apple 芯片包放入 `~/Applications` 并正常启动，系统自动注册扩展。原位替换为 1.0.1 后，系统识别到新版本并返回一个小号组件描述。                                             |
| 共享快照刷新 | 宿主先后发布示例卡组 15（8 张）和 27（3 张）。独立扩展进程在 `getTimeline` 读到对应快照，系统日志确认时间线重载成功。                                                        |
| 真实桌面点击 | 宿主退出、自动化停止后，连续点击「示例卡组 27」共 6 次。系统打开 URL 成功 6 次，Electron 收到 6 次，首次冷启动，随后 5 次复用同一进程。每次都选中卡组 27，扩展均读回新快照。 |
| 无效目标     | 单独通过系统 URL 打开不存在的卡组 99，宿主拒绝请求，保留原来的卡组 15。                                                                                                      |

验证包没有窗口，选择卡组仅改变内存中的样例和共享快照。点击同一卡组时数字不变。实验没有验证正式复习页的导航或开始复习。

## 关键实现

1. **打包与签名。** 使用 SwiftUI 和 WidgetKit 编译 `.appex`，部署目标为 macOS 14。扩展的 `NSExtensionPointIdentifier` 为 `com.apple.widgetkit-extension`。在 electron-builder 的 `afterPack` 将扩展放入宿主的 `Contents/PlugIns/`。本次使用的打包器默认跳过该目录，需单独签扩展，再签宿主。两者使用同一开发团队和同一 App Group，只有扩展开启 App Sandbox。分别核对最终签名里的权限，避免把 Electron 的运行权限带给扩展。
2. **共享快照。** 在 Electron 主进程加载 Swift 编写的 Node-API 模块，以宿主身份通过 `FileManager.containerURL(forSecurityApplicationGroupIdentifier:)` 获取共享目录。实验使用 `<TeamID>.<组名>` 格式的 macOS App Group。主进程先写临时文件，再原子替换 JSON，随后调用 `WidgetCenter.shared.reloadAllTimelines()`。扩展只解码展示字段和跳转链接，不打开 SQLite。
3. **点击分发。** 组件通过 `widgetURL` 交付独立测试协议 `tau-widget-lab://action/flashcard?deckId=27`，与正式的 `tau://` 隔离。冷启动时 `open-url` 实际早于 `ready` 到达。宿主提前监听并暂存请求，就绪后校验路径和目标再处理。热启动复用同一路径。

## 最容易误判的地方

**签名和注册成功后，系统仍可能无法加载组件。** 初版通过了公证，`pluginkit` 能列出扩展，扩展初始化也能读取快照，但 `chronod` 查询组件描述时连接中断，报错 4099。对照 Xcode 的 app-extension 构建命令，发现直接调用 `swiftc` 时遗漏了系统扩展入口。修订版使用以下链接参数，系统重试后查询成功，随后执行了预览和时间线回调。

```sh
swiftc -parse-as-library -O -application-extension -target arm64-apple-macosx14.0 \
  -Xlinker -e -Xlinker _NSExtensionMain Widget.swift -o LabWidget
```

**刷新请求和读到新数据要分开核验。** 每次发布生成新 UUID，扩展回写回调阶段、进程号、Bundle ID 和实际解码的快照。按 UUID 匹配本次发布并核对完整字段，再从 `chronod` 确认重载成功。只看到初始化、预览或旧回执都不足以证明桌面更新。

**同一台 Mac 可以同时展示手机和本机组件。** 现场的「在 iPhone 上继续」提示来自连续互通提供的 iOS 极速收集组件。核对 `NotificationCenter` 日志中的扩展标识和 `Launching from widgetURL`，才能将桌面点击与本机宿主收到的事件对应起来。

## 尚未验证的边界

- 实机运行覆盖 Apple 芯片上的 macOS 26.5.1。未在 Intel 真机或最低部署版本运行，也未走正式 Tau 的自动更新流程。
- 实验只验证了宿主主动发布快照。完全退出后的跨日刷新、切库隔离、资料库不可用和桌面隐私设置仍需单独设计。
- 没有验证 App Intents 写入。直接完成待办涉及子任务级联、周期实例、正文待办回写和增量同步，不能从只读快照的结果推断写入可行。

如重新评估，可参考[移动端快照与系统入口](/docs/architecture/mobile.md#桌面小组件与系统快捷入口)、[桌面签名与公证](/docs/guides/ops-macos-code-signing.md)及 Apple 的[共享容器](https://developer.apple.com/documentation/xcode/configuring-app-groups)和[小组件刷新机制](https://developer.apple.com/documentation/widgetkit/keeping-a-widget-up-to-date)。
