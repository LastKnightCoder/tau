# 手写技术取舍与依据

[离线交接与实测](exploration.md) · [引擎边界](engine.md) · [持久数据](data-and-sync.md)

本轮核对日期为 2026-12-20。以下是针对 Tau 的工程判断。文中列出来源和验证条件，编译成功只证明候选可以进入下一轮实验。

## 先确定自己需要掌握什么

**优先自己维护跨端可见的编辑结果。** 包括样本有效性、压感曲线、笔型版本、变换和切除语义。平台负责输入和合成。路径、曲线、空间查询和布尔运算可借用成熟库。第一轮只落在隔离实验中，不把所有候选直接带进正式客户端。

### 现有实现适合作为对照

[创建手势](/packages/whiteboard/src/extensions/creators/handwrite.ts)用屏幕距离筛样本，单点被忽略，最高接纳 2,000 点。每次加入点都能触发整笔几何构造。长笔仅优化文档提交次数不能解决所有拟合成本。[几何工具](/packages/whiteboard/src/utils/HandwriteUtil.ts)设置了 `simulatePressure: true`。[perfect-freehand 1.2.3](https://github.com/steveruizok/perfect-freehand) 的真实压力路径要求关闭该选项。已经有 pressure 字段和默认使用实际压力是两个独立事实。

旧笔迹要继续使用原有风格和轮廓解释。将默认模拟改成实压不能回溯还原真实力度。第一轮以同一路径的力度升降、零压力、未知压力、重复位置、单点、长笔、抬笔预览交接对照。对比时保留相同原输入，清楚区分画布阈值造成的变化和笔刷自身差异。

### Google Ink 值得借鉴的部分

核对 [Google Ink 源码 8289ee7](https://github.com/google/ink/tree/8289ee70cf6c8580aa29b89beab9fa9c750cb068) 和 [AndroidX Ink 模块](https://developer.android.com/develop/ui/views/touch-and-input/stylus-input/ink-api-modules)。前者是 C++ 实现，仓库声明未对底层接口稳定性作强保证。后者提供 Android 侧成套的输入、笔刷、几何、渲染与存储接口。

| 借鉴点                                                                                                                                                                | Tau 的处理                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| [InProgressStroke](https://github.com/google/ink/blob/8289ee70cf6c8580aa29b89beab9fa9c750cb068/ink/strokes/in_progress_stroke.h) 区分真实与预测输入，更新后替换旧预测 | 笔尖只重建可变尾部，已确认前缀可分段入草稿。预测尾不进历史、传输和文件                                                                   |
| [CodedNumericRun](https://github.com/google/ink/blob/8289ee70cf6c8580aa29b89beab9fa9c750cb068/ink/storage/proto/coded_numeric_run.proto) 分离偏移、尺度和差值         | 用独立块量化、差值编码做容量对照。量化误差、局部重写和解码失败隔离分别测，不能先承诺它是最终格式                                         |
| [KMP 构建文件](https://github.com/google/ink/blob/8289ee70cf6c8580aa29b89beab9fa9c750cb068/ink/kmp/BUILD.bazel) 有原生静态库和 Embind Wasm 目标                       | 该提交的 Wasm 入口直接依赖几何绑定，不能从目标名称推断浏览器可完整创建笔刷与编辑笔迹。接入前须证明从输入到可编辑输出、打包体积和升级成本 |

[AndroidX 发布说明](https://developer.android.com/jetpack/androidx/releases/ink) 此次核对的稳定线为 1.0.0，1.1 预览线增加 iOS/KMP 能力。实验性 Metal 渲染与稳定 Android 能力分开看。Google Ink 适合作为原生对照和独立候选。当前不同时养一套 C++、一套 Rust 和三套笔型解释。若共享核心在真机长期落后，重新比较同一组输入的端到端成本，不以语言偏好淘汰现有实现。

### Apple、Android 与桌面输入

- [PencilKit 数据模型](https://developer.apple.com/videos/play/wwdc2020/10148/)使用样条控制点、变换和蒙版。控制点不能直接当实测采样点。仅保留未擦除中心线路段，可能丢掉笔画边缘残留。PKCanvasView 可以用作同机书写对照，定制路线从 UIKit 采集并处理[合并事件](https://developer.apple.com/documentation/uikit/getting-high-fidelity-input-with-coalesced-touches)与[临时预测](https://developer.apple.com/documentation/uikit/minimizing-latency-with-predicted-touches)。
- [Android MotionEvent](https://developer.android.com/develop/ui/views/touch-and-input/stylus-input/advanced-stylus-features) 有历史、压力、方向和倾角。按指针身份撤销误触，覆盖整组取消与单指针取消，不能把手掌取消误当笔已结束。不同硬件能力单列。
- [Pointer Events](https://www.w3.org/TR/pointerevents3/#dom-pointerevent-pressure) 规定无压感设备按下期间可报告 0.5。一个 0.5 无法判断设备是否支持压力。以能力和来源标注样本，缺失用等宽线，不能把零值一律改成 0.5。只消费一次合并事件序列，不能同时重复累加主事件。

## Rust 复用筛选

版本及许可证按 crates.io 对应版本元数据和本机 Cargo 清单核对。下表列首轮候选，选择按具体职责而定。

| 直接候选                                                                      | 许可表达式        | 可能复用                                                                                                 | 需要证伪的风险                                                                             |
| ----------------------------------------------------------------------------- | ----------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [kurbo 0.13.2](https://crates.io/crates/kurbo/0.13.2)                         | Apache-2.0 OR MIT | 曲线、仿射、容差展平、导出                                                                               | 固定容差在大倍率会露折角，不让展平后的顶点成为唯一原件                                     |
| [lyon_tessellation 1.0.23](https://crates.io/crates/lyon_tessellation/1.0.23) | MIT OR Apache-2.0 | [宽度属性](https://docs.rs/lyon_tessellation/latest/lyon_tessellation/struct.StrokeOptions.html)与三角化 | 变宽急弯、自交和接缝需实测。三角形重叠时透明笔不能直接逐片混色                             |
| [i_overlay 9.3.0](https://crates.io/crates/i_overlay/9.3.0)                   | MIT OR Apache-2.0 | 固定精度空间内的闭合区域差、交、并                                                                       | 自交、微小残片、坐标量化和大平移。限制在已命中的局部，避免拖动中重算整板                   |
| [rstar 0.14.0](https://crates.io/crates/rstar/0.14.0)                         | MIT OR Apache-2.0 | 可见区域、套索、橡皮候选                                                                                 | 包围盒仅做粗筛。先对比现有 rbush 能否满足桌面需要，避免两个索引不同步                      |
| [tiny-skia 0.12.0](https://crates.io/crates/tiny-skia/0.12.0)                 | BSD-3-Clause      | 参考栅格化、单笔覆盖蒙版、离线对照                                                                       | 大画面全尺寸缓存和重复合成占内存。只在需要的分区生成，不能据 CPU 栅格速度推断移动 GPU 性能 |

独立探针使用 tiny-skia 的 std、关闭默认特性，其他四项用默认特性。`cargo check` 已覆盖 wasm32-unknown-unknown、aarch64-apple-ios、aarch64-linux-android。首次解析得到 30 个外部包，含 BSD-2-Clause 的 arrayref 与 BSD-3-Clause 的 tiny-skia-path。类型检查只覆盖编译阶段。另见[几何行为探针](exploration.md#第一次行为探针)与[旧笔刷、插值和缩放反例](exploration.md#曲线旧笔刷与坐标缩放)。

**引入前的许可核对。** 当前仓库自身许可见 [LICENSE](/LICENSE)。perfect-freehand 安装包声明 MIT，Google Ink 和 [Ink Stroke Modeler](https://github.com/google/ink-stroke-modeler) 声明 Apache-2.0。若实际分发，按锁定依赖和启用特性核验每个直接与传递组件、文件头及额外字体纹理，保留所选许可文本、版权与免责说明。核对 [MIT](https://opensource.org/license/mit)、[BSD-3-Clause](https://opensource.org/license/bsd-3-clause)、[Apache-2.0 第 4 节](https://www.apache.org/licenses/LICENSE-2.0) 涉及的声明、修改标记和适用 NOTICE。系统 SDK 单独按平台条款处理。仅声明候选不构成分发审查结论。

## 从手写问题选择算法

| 问题             | 先实验什么                                                                                                                                                                                              | 怎么推翻                                                                                                                                                      |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 慢写抖、快写落后 | 原始输入、固定低通、[1€ 自适应低通](https://gery.casiez.net/1euro/)。以采样时间计算速度，先调静止噪声再调速度响应                                                                                       | 比较稳态直线横向误差、急转角偏离、匀速段空间落后和末端偏差，保留抖动下降却削掉尖角的反例                                                                      |
| 不规则点距与尖角 | 连续非重复点先比较线段和向心 Catmull–Rom。局部四点换算为三次 贝塞尔段，前一段只在获得足够邻点后固定                                                                                                     | [Yuksel 等人的证明](https://www.cemyuksel.com/research/catmullrom_param/)只涉及特定参数族的段内性质，无法保证跨段不交或变宽轮廓不重叠。重复点、转折与抬笔单测 |
| 压感和笔锋       | 先用单调、有限最小宽度的压力曲线和等宽对照。位置和力度分开处理。缺压力不伪造硬件能力                                                                                                                    | 同一轨迹改变压力必须能改变实压笔宽，不能改变等宽笔。抬笔零压力不能产生长尾或突然变粗                                                                          |
| 荧光笔回折       | 把同一笔的所有覆盖合成一个蒙版，再按该笔透明度与底图混合。不同笔保持叠色，见 [W3C 合成与分组](https://www.w3.org/TR/compositing-1/)                                                                     | 同一笔往返若变深，或两次独立笔划全无叠色，检查分组。透明度合成和 Multiply 色彩混合分别验证                                                                    |
| 部分擦除、套索   | 笔迹局部坐标中保留有身份的切除范围，先包围盒、再对剩余可见轮廓精确求交。套索的包含或相交口径要显式声明                                                                                                  | 挖空、仅擦边、反射变换、两次重叠擦除后撤销一次，均不能以白色覆盖冒充删除                                                                                      |
| PDF 导出         | [PDF 1.7 第 12.5.6.13 节](https://opensource.adobe.com/dc-acrobat-sdk-docs/standards/pdfstandards/pdf/PDF32000_2008.pdf#page=413) 的 InkList 是路径，外观流可另行描述呈现。区分可编辑中心线与高保真外观 | 外部阅读器打开、移动、再导出后复查。若重新生成外观会丢压感或蒙版，只宣称已验证的能力                                                                          |

**为什么分开选。** 滤波决定跟随何种轨迹，插值决定点间曲线，笔刷决定宽度和覆盖，栅格器决定像素。三次贝塞尔是可交换的曲线表示，向心 Catmull–Rom 适合局部插值，B 样条通常不穿过每个内控制点。压力变化和时间信息不能在几何去重时一起丢弃。与引入带弹簧和预测的运动模型相比，第一轮用可解释的小基线找出问题归属。
