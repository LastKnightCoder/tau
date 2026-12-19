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

## 三端交换

先在仓库根目录运行 `node docs/tasks/whiteboard-pdf-ink/lab/run.mjs --lab`，再回此目录。需要 Chrome 与 Playwright CLI。可用 `PWCLI` 设置命令所在路径。依次执行 `python3 build.py sim android`、`python3 relay.py sim --install`。有授权的真机可把 `sim` 换为 `ipad`。驱动只在本机回环地址短暂提供离线实验页，通过实际桌面导入导出操作传递文件。等宽和合成压力各跑一轮，Android 和来源端都要冷启动重读。桌面证据放在 `output/playwright/ink-<类型>-<编号>/`，移动端保存每步的 `fixture.json` 与命中结果。这条链路验证文件交换，不接入增量同步。

## 检查路径

```sh
node --test web/pointer.test.mjs
python3 trial.py sim android --case edge
python3 trial.py sim android --case burst
python3 trial.py sim android --case arbitration
python3 trial.py sim android --case fault
python3 trial.py sim android --case erase
python3 system_input.py sim
python3 system_input.py android
python3 system_input.py sim --tool erase
python3 system_input.py android --tool remove
```

- `boot` 为冷启动探针。`input` 在平台采样后送入点与短划，`edge` 覆盖分批边界，`burst` 在页面回执前连续写入，`arbitration` 模拟触点归属，`fault` 检验坏数据和恢复，`erase` 检查密集切口、空擦、整笔移除、单点清理和历史。
- `system_input.py` 仅操作专用模拟器，用 XCUITest 和 ADB 从系统产生触摸，`--tool` 可选 `pen`、`erase` 或 `remove`。校验应用内接纳、撤帧、保存和读回。笔压、掌触硬件与真实笔尖延迟不在模拟器结论内。
- `python3 trial.py sim --case soak --seconds 1800` 在前台持续回放，建议先用 10 秒试跑。独立应用测量时保持亮屏，完成、失败或心跳停止后解除。每 24 笔重读，报告记录本进程内存、温控和调度帧，后台进程与实际显示延迟不在统计内。
- 报告按 `runs/<设备>/<场景>-<编号>/report.json` 保存，另有 `evidence.png`。只接纳本次请求的编号。未收到回执、原稿元数据变化或期望不符就停止。失败时先检查该运行目录与 `diagnostics.json` 里的计数。手写内容留在设备上。
- 重复实验可省略 `--install`。结束时执行 `python3 simulators.py stop sim android`，不用擦除设备。
