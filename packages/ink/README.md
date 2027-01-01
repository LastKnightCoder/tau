# @tau/ink

工作区内的手写引擎。输入、视口、颜色、历史和数据接纳归宿主。引擎给出笔迹几何、分批预览、局部擦除及圈选结果。导入模块不会创建画布、编译 Wasm 或打开存储。

## 构建和调用

在仓库根执行 `pnpm --filter @tau/ink build:wasm`。默认产物在 `packages/ink/target/wasm32-unknown-unknown/release/tau_ink_wasm.wasm`，指定 `CARGO_TARGET_DIR` 后改用对应目录。宿主随自身打包该文件，按需加载字节或复用已经编译的 `WebAssembly.Module`。执行 `pnpm --filter @tau/ink test` 会先构建默认模块再通过公开入口检验会话隔离。

- [会话与几何](src/index.d.mts)从 `@tau/ink` 导入。每个书写面创建一个 `createInkEngine(source)`。移动端主线程使用 `await createInkEngineAsync(wasmModule)`，只在书写面之间复用编译模块，每次打开单独准备整笔和预览实例。新笔可用 `naturalBrush(width, response)`，已有笔用原始参数。笔刷内部编号只供兼容重放与底层调用，工具栏使用命名笔刷。
- [固定轮廓](src/fixed.mjs)用 `createFixedStroke(points, cuts)` 接收局部坐标的闭合二次曲线控制点。直接使用 `stroke.geometry.path` 绘制 SVG，`stroke.geometry.outline` 用于 Canvas。坐标已经是内容单位，无需乘采样笔的 SVG 比例。跨线程批绘可在工作线程调用 `prepareFixedStroke(points)`，将结果连同 `controls.buffer` 转移给接收端，再用 `createFixedStroke(prepared, cuts)` 创建笔迹。该结果只用于同版引擎内的临时缓存。传递后不得修改控制点或用它们替换存档。只有原始中心线可信时才调用 `adjustFixedWidth`，每次从原轮廓计算。
- [画布绘制与命中](src/canvas.d.mts)从 `@tau/ink/canvas` 导入。宿主提供绘制和命中上下文、视口、暂画图层。内容点到设备像素的换算为 `(坐标 × scale + 偏移) × ratio`，旋转与跨页裁切由宿主提前处理。
- [激光笔](src/laser.ts)从 `@tau/ink/laser` 导入。`createLaserTrail(element)` 在当前输入面绘制临时轨迹，宿主按触点身份调用 `start / append / end`，离场调用 `dispose`。激光输入不交给原生书写层、笔迹会话或协作光标。
- [选区图片](src/selection.ts)从 `@tau/ink/selection` 导入。`selectionPng` 在独立白底画布上接收宿主绘制的可见笔迹。宿主提供选区有效性检查，识别与转存分别复核。
- 白板使用 `@tau/whiteboard/extensions` 的 `createWhiteboardInk(source)`。输入点相对起笔原点。返回的边界提供元素位置和尺寸，SVG 路径配合 `inkSvgScale` 绘制。适配器仅处理几何，调用方保留原始采样，按原有命令机制提交。
- 原生宿主链接 `tau-ink-core`，每次并行接触各持有一个 `StrokeStream`。Swift 和 Kotlin 的平台桥负责输入和缓冲区所有权。换笔时重置，续批沿用同一笔刷。原生与 Wasm 都调用同一份 Rust 滤波和轮廓计算。

## 无压自然笔

新落笔确认只有位置和时间时，给自然笔使用 `motionBrush(width, response, zoom)`。样本压力仍为 `-1`，把返回的笔刷和原始时间一起保留。其 `motionScale` 为落笔时的视口倍率，用于把内容坐标速度换成屏幕速度。回放不使用当前缩放替换它。真实压感走 `naturalBrush`，压力为零也是有效输入。等宽笔和荧光笔不模拟提按。

[Rust 笔锋](core/src/motion.rs)接收平滑后的轮廓。只有启用模拟且响应大于零的自然笔才进入该步骤。预览用每笔独立的 `MotionNib`，重算起笔和还会受提笔影响的尾段。连续输入的起初几批可能尚无稳定前缀，此时 `start` 与 `stable` 都为零，整段替换。命中、保存和重画使用同一份轮廓规则。

## 停笔规整

压感笔或等宽笔开启规整时，每次落笔创建 `createShapeHold(raw, zoom, engine.fitShape, preview)`。真实点仍追加到同一份 `raw`，每个点（含抬笔末点）追加后调用 `update()`。笔尖停稳 300 ms 后，[共享核心](core/src/shape.rs)尝试拟合直线、圆、矩形或单笔箭头。不能可靠识别时保留自由笔迹。

`preview` 收到候选点列时，用 `shapePath(candidate, width, level)` 单独预览。继续移动时收到 `null`，用原预览会话接回真实点。所有退出路径都要调用 `close()` 取消计时，只有正常抬笔才接纳它返回的候选。用候选点列和 `shapeBrush(width)` 代替原笔提交一次，沿用原页、笔型、颜色和透明度。不要把候选追加到原笔的滤波流。

Swift 和 Kotlin 原生视图在本地计时，按起笔时的屏幕倍率调用同一份 `fit_shape`。抬笔只回传一组采样，`fitted` 标明是否使用规整笔刷。中断时沿用宿主对真实输入的保全规则。

## 一次接触

```ts
import { createInkEngine, createStroke, naturalBrush } from "@tau/ink";

const engine = createInkEngine(wasmModule);
const brush = naturalBrush(5);
const pen = engine.beginStroke("pen", brush);
const raw = [10, 20, 0.4, 0];
try {
  pen.append(raw);
  raw.push(14, 21, 0.7, 8);
  const delta = pen.append(raw);
  // 暂画消费 delta，抬笔时按全部真实点结算。
  const original = createStroke(raw, "pen", 0, 1, "stylus");
  const stroke = { ...original, brush: engine.completedBrush(original.rows, "pen", brush, true) };
  const bounds = engine.geometry(stroke).bounds;
} finally {
  pen.close();
}
```

- 原始点每四个数为横纵坐标、压力和距落笔的毫秒数。压力范围为 0 到 1，缺失用 -1。时间不可倒退。几何把第三项改为直径。原始数组在一次预览期间只能向尾部追加。提交会复制采样，之后按不可变数据处理。
- `append` 接受累计输入，只处理新增部分。返回的几何自有底层存储。从 `start` 到 `stable` 之前追加到稳定前缀，剩余部分替换暂态笔尾。下标按浮点元素计。重复提交相同长度不重复出墨。错误批次结束该预览，保留原始输入供宿主处理。取消只关闭预览，无文档副作用。
- 关闭所有会话后用 `releasePreview()` 释放空闲预览实例。切页时清理图层与几何缓存。几何、蒙版、SVG、滤波状态均不能替代原笔或用作持久格式。
- 默认 Cargo 构建只包含 core 和 wasm，Wasm 不含稿件交换、SQLite 或同步功能。[实验文档](validation/document/Cargo.toml)和[实验存储](validation/store/Cargo.toml)由独立 Ink Lab 消费，使用 `cargo test --locked --workspace` 复核实验宿主。只有实验宿主启用 Cargo 特性 `lab-transfer` 并加载 [交换适配](validation/codec.mjs)。应用业务不得依赖 `validation/`。
