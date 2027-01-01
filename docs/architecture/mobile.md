# 移动端页面栈架构（router）

## 架构总览

页面栈位于 **`src/router/`** 独立框架层，页面以 `definePage` 单文件声明。

```
L5 开发者 API   definePage / usePage / usePageLifecycle / usePageGuard / useBackHandler /
                usePageQuery / usePageStore / navigator(push/pushForResult/finish/goBack)
L4 页面数据     TanStack Query（key 参数化=每实例缓存，refetchOnResume 声明式返回刷新）
                + zustand 工厂 per-instance 页面 store
L3 渲染与生命周期 PageHost/OverlayHost（<Activity> 保活、双页同动转场、边缘手势、生命周期分发）
L2 注册与 Schema definePage 协议 + paramsSchema DSL（编译期类型推导 + 运行时净化）
L1 路由核心     纯函数栈机（src/router/core/，无 React，可单测）
```

## 页面声明

页面以 `definePage` 声明参数、身份、数据、私有 store、守卫与组件，`features/**/pages/*.page.tsx` 由 glob 注册。声明式数据和 per-instance store 随页面身份归属，页面内部通过 router 提供的 hooks 访问。

新增页面、结果回传与浮层接线见 [移动页面与浮层开发](/docs/guides/dev-mobile-pages.md)。

## 页面身份（match 三态）

- `single`：全局一份，重复 push = bringToTop + 更新 params（settings/search/diaryHome/todo/about）
- `params` + `getId(params)`：按参数身份去重（contentDetail 按 contentId）；`popTo(key, params)` 只认参数身份相同的实例，
  返回是否找到
- `multi`：每次 push 新实例（todoDetail 嵌套）

单例/多例声明在页面注册处（Android launchMode 宿主声明流），调用方不操心。

## 应用前后台与任务期限

应用启动时统一接收原生挂起和恢复、焦点及页面可见性变化。AI、同步和协作直接订阅状态变化，插件广播沿用[插件生命周期](/docs/architecture/plugin-portability.md#应用前后台生命周期)。同步和协作的短时收尾共享首次离开的截止时间，迟到的会话也只取得剩余时间。Android 的[后台实时同步](database-replication.md#移动端前后台同步)另由原生服务确认，不延长协作上传。回到前台先核对是否已过期，系统另行授予的执行时间仅供对应的同步任务使用。页面导航不重置应用状态。

## 生命周期（三层 + 返回）

| 层     | 事件                                     | 触发                                                                       |
| ------ | ---------------------------------------- | -------------------------------------------------------------------------- |
| 存在级 | onInit / onDestroy                       | 组件首次挂载 / entry 离开栈（由 Host 显式分发，不受 Activity hidden 影响） |
| 显示级 | onEnter/onEntered、onLeave/onLeft        | 转场动画前/后                                                              |
| 恢复级 | onResume / onPause                       | 从上层返回 / 被 screen 覆盖（overlay 打开不触发，同 iOS present）          |
| 返回级 | useBackHandler / usePageGuard / canLeave | 消费返回 / 阻止离开（quickCapture 已用 backHandler 收编系统返回）          |

### 页面位置 × 事件真值表

| 页面位置               | effect 状态                 | onInit/onDestroy       | onPause/onResume | 说明                                        |
| ---------------------- | --------------------------- | ---------------------- | ---------------- | ------------------------------------------- |
| 栈顶（active）         | 挂载                        | —                      | onResume         | 正常交互                                    |
| 紧邻下层（underlay）   | 挂载                        | —                      | onPause          | 转场中可见（视差层）                        |
| 第三层及以下（deeper） | **卸载**（Activity hidden） | —（不触发）            | —（phase 不变）  | 页面内一切 useEffect 在此期间停止、回浅重挂 |
| entry 离开栈（pop）    | 卸载                        | onDestroy              | —                | 真正的销毁                                  |
| LRU 逐出               | 卸载（内容 null）           | 恢复时 onInit 再次触发 | —                | DOM/state 丢失，query 缓存恢复数据          |

页面被压深（deeper）时 React `<Activity>` 会停止组件 effect。视图订阅、定时器与编辑器
connect/disconnect 使用普通 effect；显示与恢复业务由 `usePageLifecycle` 的对应事件处理。
文档会话的创建、装配与最终释放使用 `usePageResourceEffect`，不能把普通 effect 清理当成文档销毁。

## 保活与数据恢复

- `keepAlive: "keep"`（默认）：`<Activity mode="hidden">`——React state + DOM（滚动/草稿）保留，effect 自动卸载
- `"data"`：非激活即卸载内容；数据留在 query 缓存（重激活 = 缓存秒显 + 后台刷新）。
  每次重新获取数据由页面 data 声明 `staleTime: 0` / `refetchOnResume: "always"` 表达
- LRU：栈内保活页面上限 10（`MAX_LIVE_SCREENS`），超出卸载最久未访问页 DOM，数据仍在 query 缓存
- 返回时刷新：`refetchOnResume` 声明，取代手写 leftDetailFromPreview effect

`PageHost` 与 `OverlayHost` 在 `<Activity>` 外建立 `PageResourceScope`。每个资源 effect
按调用位置和依赖持有创建结果；临时隐藏不执行资源清理，恢复时复用原会话与撤销历史。
作用域的 `visible` 与对应 Activity 同步，并结合祖先作用域判断可见性；今天页插件卡片的嵌套 Activity
同样建立作用域。可见页面内真正移除编辑器时立即释放对应资源，隐藏时则继续保留。
依赖变化、内容被 LRU 淘汰、`keepAlive: "data"` 卸载内容或页面真正卸载时释放对应资源。
本地正文、共享正文的树包装器及 Markdown 导入预览使用该作用域；共享文档只释放视图自身的树，
不销毁协作管理器持有的 Y.Doc。非页面宿主的资源 effect 随组件挂载与卸载运行。

本地正文关闭时先使未完成的加载失效，等待编辑器输入清理和本机日志队列写入，再释放资源来源、
树与 Y.Doc。已经接受的输入按数据库身份和替换代数校验持久化，不因视图暂时隐藏而放弃保存。
`localContentRetirement` 持有关闭失败的会话；再次打开同一数据库代数的正文时先重试旧会话收尾，
成功后才读缓存，避免旧写入丢失或与新会话交错。加载结果交付前检查取消状态，已卸载的页面不重新挂载文档。

每个 screen 与 overlay 的内容区由 `PageContentBoundary` 隔离渲染异常。异常后清理当前内容资源，
保留页面层与返回仲裁，用户可返回或重试挂载；详细错误写入日志。页面边界与应用级兜底均使用面向用户的恢复提示，
不在正式界面展示内部异常消息。

## overlay（浮层）

overlay 与 screen 同走 definePage（`layer: "overlay"` + `presentation`）。
可见性规则：**overlay 只在"最新 screen"之上时显示（createdAt 新旧判定）**——
preview 打开 contentDetail 时浮层自动隐藏（状态保留），返回自动恢复，
取代旧的 previewUiSnapshot/previewCardId params 快照机制。

## 返回分发

统一入口 `navigator.goBack(source)`（android/gesture/ui/code）：

1. `useBackHandler 询问栈顶（overlay 优先）：true = 页面已消费`
2. `usePageGuard` / `canLeave` 询问：false = 阻止
3. `window.history.back()/go(-n) 驱动，popstate 恢复栈（浏览器历史为准）`
4. 根页：Android 双击缩小应用（2s 窗口）/ iOS 静默

**history 契约：增长动作 setState + pushState；replace 动作 setState + replaceState（被替换页
不残留浏览器历史）；缩短动作（pop/popTo/popToTop）由 history.back/go(-n) 驱动，深度按
"当前总深度 − 目标态总深度"计算（popTo 到 overlay 目标时，盖在其上的 screen 一并弹掉）。
**

**popstate 恢复走 schema 净化 + 按位置对齐保留 entry id。**

返回链路补充：goBack/pop/finish/cancel 均可等待（返回是否驱动了回退）；结果通道的
settle 在守卫通过后才落账（拒绝路径不残留）；手势提交被拒时自动回弹。Tauri 环境中的
窗口关闭请求接入同一 `goBack` 仲裁。`onBackButtonPress` 仅在 Android 运行时注册；
iPhone、iPad（含桌面模式 User-Agent）和其他平台不调用该 Android 专属接口。

## 浮层返回拦截（Sheet 优先关闭）

返回统一由 router 仲裁，先处理真正栈顶 entry 内的浮层，再处理页面。BottomSheet、ActionSheet、SnapSheet 和 MobileConfirmDialog 自动登记关闭处理器，业务不另加原生返回监听；确认框返回按取消处理，loading 的处理沿容器契约。

同一页面允许多个处理器，注册时序等于打开时序，按 LIFO 询问。被较新 screen 覆盖的旧 overlay 不拦截新页面。返回流程在微任务窗口内防重入，结果通道只在守卫通过后结算。

通用 Sheet 先完成退场，再回调页面关闭；有保存屏障或自定义离开语义的页面才由 backHandler 接管。自建 Portal 浮层使用 `useSheetBackDismiss`，需要身份保活、结果回传、守卫或深链时使用 overlay 路由页。

编辑器通过平台中立的 `OverlayBackDismiss` 接 `MobileEditorOverlayDismiss`，不直接引用 router。关闭、隐藏和卸载时撤销登记；没有页面上下文时保留浮层自身的关闭入口。接线步骤见 [移动页面与浮层开发](/docs/guides/dev-mobile-pages.md#浮层与返回)。

## 手势与转场

- 双页同动：push 时栈顶滑入 + 下层 25% 视差；pop 反向（AnimatePresence exit）
- 横向跟手手势（左边缘返回、tab 根左右滑）共用 `router/swipeCommit.ts` 的松手判定：速度取松手前 100ms 内触点样本估计
  （停顿超 100ms 记 0）；位移 <24px 或反向速度 ≥0.3px/ms 回弹，速度 ≥0.3px/ms 快扫提交，否则按惯性落点
  （位移 + 速度×200ms）过半屏提交
- 左边缘 28px 跟手返回（中等与宽档从左导航条右缘起算）：仅 slideRight 顶层且无 overlay；
  起手点在 `data-no-edge-back` 标记内（编辑器块把手等自带拖拽的控件）时不跟手；栈顶页有声明 `blockEdgeBack` 的返回消费器
  （`useSheetBackDismiss` 一律声明：页内浮层、块选择、拖拽等打开期间必定消费返回）时也不跟手，否则页面被拖出、松手后弹回。
  条件消费的 `useBackHandler`（未保存确认等）不声明，手势照常跟手。页内多级浏览不要用 `useBackHandler` 消费返回来退级
  （拖出的是整页、露出的是上一页），每级做成同一 page 的独立实例：项目详情 `projectDetail` 按 `projectId:itemId` 身份
  每层一个实例，进入子层 push、面包屑跳祖先用 `popTo(key, params)`（栈内没有该层时 `replace`）
- 转场编排集中在 `PageHost`，页面组件不写 motion

## 窗口档位与平板布局

窗口按 `router/windowClass.ts` 声明紧凑、中等与宽三档，壳层和浮层订阅当前窗口宽度，页面内容按自身容器宽度排版。转屏与分屏仅改变布局，不重建页面栈或草稿。

紧凑档由 Tab 根的 AppDock 承载主导航，中等与宽档改用常驻 AppRail。两者共用导航映射和新建动作，功能顺序由同一来源与本机排序偏好派生。开启编译期 AI 开关时，紧凑档底栏正中为 AI 对话入口、原新建 ＋ 迁至四个 Tab 顶栏右上角（`HeaderQuickCreateButton`，保留轻点菜单与长按语音速记），宽档左导航条在「卡片」与「日记」之间增加「AI」项并保留顶部 ＋；关闭 AI 开关时底栏保持原 4 Tab + 中央 ＋，宽档不渲染 AI 项。导航项溢出由辅助入口承接，页面不按设备型号分叉。

`router/screenInset.ts` 唯一写入左侧页面偏移，PageHost 及手势使用同一页面区域。页面内 fixed 元素跟随该区域，不能覆盖导航条；宽档收起 Tab 滑切与底部 Dock 占位。

音视频详情进入全屏时将原播放器提升到 WebView 顶层，保留播放会话和笔记编辑器，返回由页面浮层统一仲裁。Android 和 iOS 宿主负责请求视频方向、收起系统栏和退出时恢复窗口设置。整屏窗口未转向时，播放器同步旋转画面和手势坐标，分屏窗口按可用空间适配。

视频笔记优先使用原件或已有缓存。普通网络视频直链、插件单文件和 HLS 均经原生媒体代理加载。DASH 双轨通过两路原生媒体代理读取范围，共用续签结果，由共享播放器使用 MediaSource 或 ManagedMediaSource 驱动同一视频元素。插件根据宿主上报的编码能力和失败候选决定回退，移动端不提供桌面 `extract` 服务。普通和全屏播放与桌面共用 `VideoQualityMenu` 和 `VideoPlaybackSession`。同档候选耗尽才回到上一画质，原画质不可用时可从剩余档位中重选。画质仅保留在本次播放器会话中。下载沿用当前候选与失败记录，打开操作菜单时重新查询本机缓存。

普通远程音视频笔记更换直链时，候选地址按正式播放方式单独试播，不读取应用缓存或上报进度。视频经原生媒体代理，音频由系统播放器直接读取，支持设备可访问的局域网音频。可播放后，`media_note_relink_remote` 在原资料库代次的捕获事务中核对条目、创建时间和原直链，只替换来源地址。详情按新的来源摘要取源，恢复同一条目的播放位置。

视频播放、分片读取、缓存和续传通过 `media_network` 逐跳校验目标，沿用[桌面媒体代理](/docs/architecture/desktop/plugins.md)的公网与虚拟网卡边界。原生请求固定已校验的解析结果，经虚拟网卡时绑定匹配的源地址。普通插件 API 和 AI 网络请求不使用这项虚拟网卡兼容规则。

「我的 › 缓存」中的 `misc.video.autoCacheOnPlay` 是设备设置，默认关闭。开启后仅在实际起播时为可下载视频发起后台任务，观看状态面板可独立发起、取消或重试。原生 `media_cache` 按资料库隔离，直链与插件引用分别计算身份，校验 MP4 或合并轨道后才登记。正在播放的文件持有租约，整机清理跳过使用中的文件和资料库原件。

通用浮层在较宽窗口使用键盘以上的居中卡片，紧凑窗口使用底部抽屉。遮罩覆盖整窗，内容安全区由容器统一派生，不在各页重复补偿。具体断点、尺寸与动效由 windowClass 和 sheetMotion 维护。

## 界面语言

今天页、导航和功能域各自维护就近 JSON 词典，接入同一宿主运行时。日期和任务摘要只返回稳定语义，显示层派生文案。切换语言不改写筛选、任务、正文或模型配置，完整边界见 [国际化](/docs/architecture/i18n.md)。

## 页面实例边界

页面 hooks 只在 PageHost 提供的实例上下文内使用；params 经 schema 净化后进入 history，UI 瞬态归页面 store。可序列化数据、查询身份和导航对象不依赖显示文案。

页面浮层挂载在所属页面根容器，随转场和隐藏一起移动；浮层内部的子浮层继承其 PortalScope。需要脱离容器裁切时由宿主选择 Portal 边界，不统一改挂 body。开发步骤见 [移动页面与浮层开发](/docs/guides/dev-mobile-pages.md)。

## 数据层

卡片列表使用参数化的分页查询，待办和日记的读取由 query 缓存去重；mutation 按所属查询命名空间失效。store 保留过滤、选择与动作编排，不重复持有另一份服务器事实。

查询键、资料库连接和原生写入上下文按身份及代次隔离。切库或覆盖后，旧异步任务不得提交到新资料库，详见 [设置文件](#设置文件)和 [插件宿主](#插件宿主)。

### 电子书与阅读进度

书库合并展示 `ebooks` 和 `pdfs`，同号记录由类型区分。导入原书和封面使用资料库资源服务。列表读取本地文件回执，打开书籍时才解析和校验原件。仅含远端地址的原书按资料库来源、书籍、原件版本、地址和摘要保留本机缓存，缓存命中时仍校验已知摘要。书目信息、阅读状态和进度保留原件的 `update_time`。TXT 与桌面端共用分章和引文定位逻辑，规则、章数、阅读位置、划线和书签在同一事务更新。阅读器、进度与桌面索引同时核对原件时间和分章规则。移动端保存划线、书签与撤销时还核对书籍创建时间。

Android 与 iOS 17 及以上的 PDF 阅读器和伴读工具使用原生 PDFium。文件选择器交付的 PDF 通过仅监听本机的单次上传地址流式写入临时文件，分享入口直接使用受租约保护的暂存文件。两种入口都经过现有原件登记、内容去重和书目事务。入库只提取基本信息，封面在入库后串行生成。普通分享附件仍受 50 MB 限制，超过此限制且不超过 2 GiB 的 PDF 仅允许收入书库。

阅读器以资料库代次、书籍身份与原件版本打开只读会话。托管原件按偏移读取并按资源清单验证分片，页面图像按视口分块渲染。EmbedPDF 负责视图、搜索与交互，数据库批注在会话内作为覆盖层恢复。关闭文档、替换资料库或销毁窗口时释放会话。较早的 iOS 系统继续使用内置 WASM 阅读器。

[PDF 手写](/packages/pdf-ink/README.md)叠放在完整阅读器的原页坐标系中。原件核验与 PDFium 使用同一分片读取和回退路径。PDF 和白板共用每个 WebView 的原生笔通道，页面转场结束后重新测量原生接笔区域。原生布局携带测量时的网页视口宽高。iOS 按该视口与 WebView 缩放还原接笔区域，让原生笔与网页橡皮、套索使用相同的位置。PDF 按起笔时的可见页、缩放、旋转与工具接收采样，原生预览裁在起笔页。每个挂载页有独立输入身份。同页变更布局仍可按原布局解释已接收输入，起笔页离开可见区域后停止该页预览，保全真实点。已退役的书写面不能再接新笔。触控笔接管时排除手掌，双指导航优先于手指书写。页面失活、弹出遮挡层和退出书写时释放输入。切库前等待手写提交。删除 PDF 先核对活动触点和设备草稿，原生事务执行期间暂停该书的新手势。移动端导出的标注文本不含手写。

书目表单提交有变化的字段，标签合并增删操作。批注以笔记 ID 和原条目为写入前提，在捕获事务内读取最新集合，其他笔记随原集合保留。关联文档确认未绑定协作会话后才能在书内编辑，已绑定的文档经对应协作编辑页打开。

移动端和桌面端的笔记摘录使用 `ebook-ref` 和 `pdf-ref`。新引用携带资料库来源标识、书籍创建时间和可用的原件摘要，不依赖两端库名与整数编号一致。缺少书籍创建时间的历史引用须由读者选择原书。带有标注创建时间的引用在该书内查找标注。原书匹配不唯一时停止跳转，标注无法确定时使用引用携带的章节、CFI 或页码。

## 白板

[白板业务页](/apps/mobile/src/features/whiteboards/WhiteboardPage.tsx)按需挂载共享画布与手写引擎，板内切页复用绑定。页面资源作用域持有会话，暂停时提交输入，真正离开时释放。视口中心和倍率按本机资料库、来源、文档代次和页记忆。详情页收起应用导航栏。窄屏保留底部工具和顶部撤销重做，宽屏在页头放置主工具栏。宿主承接插入、页面管理、打开原文和选区属性，画布负责编辑与手势分派。画布内工具栏和外部悬浮控件的实际边界一起传给原生笔用于命中避让。

[移动适配层](/apps/mobile/src/features/whiteboards/session.ts)与桌面共用[白板客户端](/packages/collaboration/src/whiteboard-session/client.ts)和待写队列。列表按本机目录和可见页映射读取，[自定义封面](/docs/architecture/database-replication.md)按需读取资料库图片或长期图床地址，自动缩略图只使用页面摘要，编辑从完整文档状态恢复。列表改名与画布共用版本化检查点，标题、简介和标签在同一事务提交。删除前核对资料库、白板身份、修订、页面归属及项目引用，共享中或仍有待写草稿的白板不能直接删除。正文稳定引用先核对资料库来源与实体身份，项目引用由本机项目条目查找对应白板页。未建立文档身份的旧页不自动转换。个人白板的托管原笔先随批次写入耐久草稿，封存时核对摘要，复用资料库原件导入。原件别名与检查点在同一事务写入，确认后才释放对应的原笔。托管原笔与图片经所属文档的资源映射解析，资源读取沿用当前资料库代次。

移动个人白板把每次本地增量立即交给耐久队列。密集输入期间按空闲时间和最长合并时间提交整板检查点，显式保存和离页仍等待待写批次排空。移动端按页为新增笔迹选择内联或托管原笔，已有笔迹保持原存储形式。桌面与移动共用原件格式，分流阈值由宿主决定。共享房间沿用即时提交。

被移除的设备重新配对后，个人白板草稿、房间绑定、提案日志、发布与回写任务按安装后的本机资料库代次隔离。即使库名和文档身份相同，新会话也不会接管或清理旧库的输入。普通重启、升级和未完成的重配仍读取原库的记录。

[保存线程](/apps/mobile/src/features/whiteboards/checkpoint.worker.ts)基于上一版检查点合并已封存批次，复用白板投影器生成页内容。iOS 在线程内序列化请求并移交二进制缓冲区，Android 使用对象参数。刷新时原生端验证检查点和原件映射，未变化的内容不重复传回。[Tauri 写入口](/apps/mobile/src-tauri/src/database/whiteboards.rs)在受管事务中校验来源、基线、文档代次、修订与页映射，同时写入文档和页面投影。回执丢失时相同文档状态可复用已提交版本。收到同代其他修改后重读并重放本批增量，再次冲突保留草稿。个人库沿用已有白板增量复制。已有页始终沿用原内容身份。增页时登记稳定槽位与实体身份，撤销后隐藏槽位，可见页列表与宿主索引同事务更新。独立引用页不增页。新增文档卡和白板引用先核对当前资料库和实体创建时间，提交时按稳定身份差量更新关系和引用计数。个人库里带共享信封的投影只读，共享编辑单独校验房间权限。

[图片插入](/apps/mobile/src/features/whiteboards/ImageTool.tsx)先通过资料库服务接管原文件，再将白板本地别名与增量放入同一条草稿。候选文档只追加本批实际引用的映射，事务校验原件清单和别名冲突。历史映射随文档保留。图文编辑共用画布命令与文档历史。白板使用[移动正文编辑器](/apps/mobile/src/features/whiteboards/BoardText.tsx)的完整扩展快照准备节点契约，测量、渲染和编辑复用同一套扩展，资源读写限定到当前白板会话。键盘工具栏操作当前聚焦的正文选区。触控模式由宿主在创建画布绑定时声明，窗口宽度决定主工具栏位置，展开侧栏只调整画布可用区域。

[原生笔输入](/apps/mobile/src/features/whiteboards/nativePen.ts)按可见画布、工具与视口配置[移动笔迹插件](/apps/mobile/src-tauri/plugins/ink-surface/src/lib.rs)。iOS 在书写工具启用时由 WebView 上方的原生画布直接接收 Pencil 的完整触摸序列，工具栏区域留给网页。原生预览保留到画布接收并经过绘制回调，再释放待确认笔迹。画布内的手指触点由白板统一处理。关闭手指书写时单指平移，开启时单指操作当前工具。双指接管时撤销手指的临时笔迹或编辑预览，以接管时的指间距和中心位置平移缩放。Pencil 落笔时终止手指预览并独占输入，抬笔后新触点可立即导航。Android 由原生视图分发触控笔。两端抬笔时都按横坐标、纵坐标、压力和相对时间的顺序传输小端 Float32 点列，通道通过 `rawBytes` 携带 Base64 编码的原始字节。网页只在原生实际接笔时结束重复预览，独立的网页书写中断仍保留草稿。原生层负责采样与当前笔预览，落笔时的页面和画布变换决定提交位置。启用[停笔规整](/packages/ink/README.md#停笔规整)时，原生层用共享核心计算独立候选，正常抬笔才可交付规整点列与 `fitted` 标志。文档与历史仍归宿主。套索、橡皮、仅本机可见的激光笔及未加载插件的宿主使用网页画布输入。页面隐藏、切页和弹层须让出笔输入。平移不重新配置原生通道。提交时须复核落笔时的写入会话，失败笔按文档来源、基线、代次和逻辑页隔离。Ink Lab 与正式宿主共用原生笔迹几何和 Rust 流式处理代码，回放与网页注入归实验宿主。iOS 业务端可在本机按次开启输入计数，默认关闭，不记录触点位置、笔迹、压力或文档标识。

[共享白板会话](/apps/mobile/src/features/whiteboards/roomSession.ts)从原白板、协作中心或邀请打开，按协作设备、服务器、资料库、房间和基线隔离草稿。编辑由白板客户端写入待写队列，再由 DocumentSyncSession 持久化提案、验证回执和确认快照。撤权和代次变化停止写入。仍有权限时可把隔离分支与同一基线的待写草稿另存到资料库，保存成功后才清理对应材料。

[本机恢复](/apps/mobile/src/features/whiteboards/roomRecovery.ts)要求房间不在当前账号的有效列表中，且协议查询明确返回已撤权、已关房或房间不存在。只重放本机同代日志和草稿，附件仅读既有缓存。原始文件名用于校验原笔，缓存路径只用于定位。每个恢复候选先持久化，再用固定文档身份另存并重开核对。解绑前再次核验房间状态和原板来源，发布或正常关闭尚未确认时仍由原交接流程处理。

恢复回执跟随本机日志版本，记录各副本身份、分支摘要与已保存批次的编号、作用域和内容摘要。解除原板绑定与写入回执共用一个事务。缺件时保留隔离稿，用户明确确认后再清理。清理前核对副本仍可打开，拒绝用旧确认删除迟到的修改。待写队列与房间日志位于不同的 IndexedDB 库，待写线程在同一读写事务内逐条比对已核验的快照并删除。身份或增量字节变化时整批回滚。队列排空后再以日志版本为条件一次清除隔离稿、回执及对应任务。中断后通过原回执续做。

[发布白板](/apps/mobile/src/features/whiteboards/publishBoard.ts)复用范围提取、资源重映射和房间基线生成。IndexedDB 发布事务按原板和房间双向定位同一绑定，保留原稿和待确认的操作。再次打开时核验资料库、设备和房间身份。作者按[白板共享交接](/docs/architecture/collaboration.md#白板共享交接)结束，确认关闭后经原有移动白板事务保存原稿与附件，再清除绑定。关闭回执已持久化时仅续做本机写入。独立引用页在房间内保留宿主的结构限制。若其他成员更改标题、页名或页结构，关闭前持久化完整结果和固定的恢复文档身份，关闭后按该身份另存并保留原页。发布失败时只有服务端确认已取消才释放待发布绑定。成员退出和手动另存继续保存独立副本。

## 协作网络与身份

协作 REST 经 Rust 网关，实时连接由 WebView 直连所选服务器。正文请求默认使用协议 2，白板状态、摘要和操作请求显式使用协议 3，并从响应的 `Date` 取得提案时间基准。白板附件上传沿用协作资源管线。发布前由房主凭待发布状态上传，已发布白板由服务端校验当前设备对协议 3 房间的成员权限。会话建立时验证缓存与远端正文均为协议 2，同基线合并保留未确认输入；不可读缓存与已换代的旧基线先备份到 discarded/，再按远端确认状态重建。不生成旧格式只读占位文档，较新协议返回升级错误。身份按规范化后的实际服务器地址隔离，同一地址的并发读取与注册仍串行化；缺失时只向该地址注册并保存。不请求旧来源摘要、不复制或合并其他地址的凭据，也不改写主库中的服务器地址。协议与存储见[协作架构](/docs/architecture/collaboration.md)。

协作中心按目录种类和版本显示正文，打开目标时才建立会话。已建立的会话继续对账，暂时的网络或服务错误可用已校验缓存离线编辑，明确撤权或协议不兼容交给协作状态处理。正文详情页等待本机绑定查询结果，确认无绑定才启用普通写入和发起共享。查询失败保持只读并提供重试。

共享正文投影在同一主库事务校验来源、房间、稳定正文身份与观察修订，并提交正文、关系、任务和编辑流水。Tauri 命令核对当前库代次与插件授权，提交后触发对应派生索引更新。

整库覆盖同步失效缓存、恢复记录和运行时中的旧正文来源，来源代次阻止迟到写入重新附着旧库。重新打开及投影前只按当前库的有效共享绑定建立来源，沿用同一绑定已观察的修订；无有效绑定时保留独立云端会话，不向主库投影。共享增量、未确认草稿、资源队列和关闭回执不随旧来源清除。作者结束共享以服务器确认修订收尾，有有效本机绑定时先保存正文，无绑定时仍可关闭房间；未知结果保留原关闭记录重试。

### 协作图片与作者存储

普通正文显式开启 `allowLocalResources`。本库上传在开始时绑定资料库与代次，通过原生资源服务登记并返回 `tau-resource:<rootHash>`，插件上传保留公网 URL。存量编号仍按缓存的 `resourcePaths` 读取；解析出的本地路径直接进入文件预览，不交给 HTTP 下载接口。正文缓存重建保留耐久资源队列和仅本机附件记录；整库缓存版本重建迁入可读取的资源与设置，原文件仍完整备份。共享来源身份、观察修订和关闭状态独立存于 `settings` 的 `session-recovery:<id>`，缓存写入与恢复记录更新同事务；读取坏缓存前保全旧元数据，格式重建时也从可读取的旧会话补齐恢复记录。会话列表合并这些耐久记录，正文缓存消失仍能触发作者恢复与收尾。

跨文档粘贴通过 `core/resources` 核验图片、预览及插件声明资源的来源引用；活动正文登记实时来源，离页后按耐久缓存核验，普通正文使用完整缓存 ID 区分资料库。目标为普通正文时先取得持久地址，目标为共享正文时再执行共享转换；缺失来源或无法本地化的内部编号拒绝粘贴，来源或目标切换后的迟到结果不写入正文。

协作编辑器通过文档 `services` 注入作用域 `IResourceService`。作者插图先走普通移动上传管线，遵守自己的 `imageBed` 图床与压缩设置，公网 URL 直接使用，本地结果再经 `collab_resource/prepare` 转成服务器资产；成员插图在同一分块上传入口传入协作目标，原生层跳过成员的图床与压缩配置，将文件缓存并登记为待上传资产。首次发布与跨文档粘贴只按节点契约中的资源声明转换地址，保留节点身份、预览地址与普通业务字段。共享视频在作者与成员端都直接进入本机附件队列，不经过图床或压缩，也不上传服务器。

原生 `collaboration_assets` 复用本机协作库的 `resources/settings`：待上传文件先写入持久队列，按原资源 ID 幂等补传，上传完成前暂停该正文的网络发送；每轮冲刷后复查耐久队列与入队代次，期间新增的资源继续处理，队列清空才恢复正文发送；服务器图片通过成员身份读取，下载有 25 MiB 上限和在途去重。`LocalImage/LocalAudio/LocalVideo` 与插件媒体通过当前文档的解析器将资产编号换成本地文件，再走既有文件读取与 Blob 预览通道，不将内部编号当作浏览器 URL。

作者收到服务器图片后由协作运行时的两秒资源任务补存，复用原生上传的压缩、配置快照与插件提供方，本地补存使用独立的协作资产目录；自己已保存的图片不重复处理。普通远程缓存与协作缓存都不视为持久存储。成功地址按文档和资源写入本机 `owner-image:` 映射，正文主库投影使用持久路径或公网 URL，共享 Y.Doc 继续保留服务器资产。失败保持待处理并自动重试，补存不依赖正文视图或原资料库打开；原资料库未激活时仅推迟正文投影，不跨库写入。

`CollaborationBackground` 在设置及插件启动阶段落定后读取本机缓存，为有可恢复记录的作者及有未确认改动的成员启动运行时。前台恢复与网络上线重试连接和资源任务。恢复冷缓存、收到远端更新及完成同步都重新触发资源检查，持久映射避免正常重连重复上传。

手机切到后台时撤下光标与活动状态，关闭房间事件连接并停止目录、资源轮询。没有待办时立即断开文档连接。有未确认编辑、待处理图片或正在退出的会话时，复用原连接和写入队列，最多保留一分钟。作者图片从写入本机或上传图床开始计入待办。尚未建连的成员会话在本机编辑时随增量保存待同步标记。图片完成后仍需文档确认，超时或会话失效后到达的图片结果不能重新挂接文档。回到前台保留原 Y.Doc 和编辑器绑定，暂停过的会话须先核对成员资格、基线和代次，再恢复收发。

详情页的发起共享面板首次打开时才加载，关闭后保留面板以完成退场，但不再持有协作运行时；运行时 hook 只释放自己已经取得的持有，迟到的模块加载不额外启动或释放运行时。

同一服务器的文档共用 WebSocket 传输。单篇重连、缓存保存失败和资源等待只暂停该篇 provider，保留原文档、Awareness 与视图订阅；已断开的连接先注销本篇文档路由再暂停，避免关闭控制帧进入下一条连接。恢复时复用 provider 并重新同步，其他文档仍沿原传输运行；传输由运行时整体停止时统一销毁，provider 与 Awareness 仅在会话退役或换代时最终销毁。

结束共享先暂停编辑、等待已有投影、冲刷本机队列并确认同步与输入草稿，再读取与修订摘要匹配的最终快照。普通定时投影在收尾期间让位；最终投影独占当前快照及契约，图片补存和主库持久化成功后才把关闭修订写入耐久恢复记录并请求关房。关闭前失败可恢复编辑；关闭请求发出后结果未知时保持只读，只按原修订重试，不再读取可能已被删除的服务器快照。回执的修订匹配后先耐久确认，再按原资料库来源与房间身份解绑、清理临时资产并完成恢复记录；每一步可幂等重试，包括最终清理回执丢失。只有服务端确认房间仍活动的修订冲突才撤销关闭标记。重启、前台恢复和切回原库均继续未完成收尾，不依赖正文视图；持久资源文件保留。普通投影被已有任务合并时保留下一轮待投影标记，避免最后一次更新滞留。成员退出只移除自己的共享会话。

## 系统语音输入

移动端系统识别经 Tauri `native-speech` 插件直接调用 Android `SpeechRecognizer` 与 iOS `SFSpeechRecognizer`，partial 结果更新编辑器临时预览，用户松手后 final 结果走统一提交路径。系统识别不经过 WebView 麦克风采集或第三方 ASR 插件；Android 依赖设备已安装的识别服务与语言包，iOS 由系统语音识别授权和可用语言决定能力。插件错误作为会话错误返回，取消不会提交已有预览。

iOS 的音频引擎在专用串行后台队列上惰性创建，音频会话激活、录音启动、停止、取消、自动续录及识别回调对会话状态的读写均在该队列执行，避免音频启动阻塞主线程上的「正在连接」界面。权限回调回到该队列后检查取消记录，识别回调在队列内检查会话 ID 与任务代次，丢弃已取消或已替换任务的结果。

正文只支持当前格式，不提供旧格式转换、恢复包生成与导出、采用远端新基线或覆盖式本机恢复。正常同步、保存和输入草稿确认仍沿原会话执行。协作缓存已经建立时可离线编辑并在重连后同步；会话未建立时保持只读和重试，不通过主库投影绕过协作写入守卫，不记录本地兜底选择标记。

## 本机 AI 服务

AI 入口由编译期开关控制：iOS 默认关闭，Android 默认开启，`TAU_MOBILE_ENABLE_AI` 可显式覆盖，前端与原生使用同一配置。关闭时不注册 AI 与语音合成页面，插件宿主不注入 AI、MCP、聊天、ASR、TTS 和图片生成适配器，也不加载插件 Skill；插件兼容性与运行检查见 [跨端插件宿主](/docs/architecture/plugin-portability.md#中心数据边界)。语音输入保留系统识别，即使本机曾选用插件识别也按系统通道执行。非 AI 前端通过构建别名和编译期分支隔离对话、插件 AI 适配器、闪卡判分、语音整理与模型目录。`ai-isolation.guard.test.mjs` 检查真实入口产物，确保其中不包含这些实现、`@tau/ai`、模型运行时或 MCP SDK。

`services/ai/` 提供不依赖页面挂载的 MobileAiService。明确消费者通过 `createMobileAiService` 创建实例，或调用惰性的 `getMobileAiService`（动态 import，不进首屏包）；服务本身不注册业务工具或功能入口，消费者是插件宿主、语音输入整理与 AI 对话。惰性单例固定 manual 权限（只读不问，写入与执行每次确认），带审批 / 提问回调（挂起到页面经 `interactions.*` 作答或运行结束），仅 `interactionMode: "host"` 的运行注入对话系统提示。公共契约、接口用法与默认行为见 [AI 公共核心](/packages/ai/README.md)。

移动插件通过现有 PluginHost 的 `ai/mcp/chat` 适配器消费同一底座；包内 Markdown Skill 随激活代次注册与回收，独立 Skill 包按自身安装与启用资格加载，不进入代码激活链。权限、额度、来源校验及未开放界面的边界见 [移动 AI 插件宿主](/docs/architecture/plugin-portability.md#移动-ai-插件宿主)。

运行层使用 `@tau/ai/runtime` 的 AiRuntime，底层为 pi-ai / pi-agent-core。桌面仍使用 Electron 主进程 AgentSession，两端共用 `@tau/shared/chat-core` 消息 DTO 和 `@tau/ai/session` 的持久历史投影。会话文件是桌面现有 pi v3；目录行沿用 chat_session，source 可为 desktop / mobile / browser。列表只查目录，单个会话分块读取并验证 revision，再投影成 messages、leafId 和 formatVersion；原模型消息与渲染投影分开，不能从展示 DTO 重建上下文。

AiRuntime 的会话与单发均经公共模型出站模块，任务路由、协议分发和执行参数口径见 [AI 公共核心](/packages/ai/README.md#模型出站契约)。原生网络边界保持凭据注入与冻结配置职责，动态会话头由公共模块生成后随标准请求转发。

原生模块在 `src-tauri/src/ai/`：库租约包含库名与代次，会话运行占用按库/会话仲裁。切库和数据库同步忙时拒绝，替换后撤销旧租约、网络上下文及上传暂存；异步调用始终绑定原库，不通过执行时 activeDatabase 重定向。服务的 scoped 工具与 MCP 在调用前后复核库身份与租约，来源撤销或重连使旧快照失效。

会话文件与目录提交通过库专属的 AI 暂存目录和事务日志协调：校验文件/目录 revision，完整暂存后刷盘，日志刷盘，再安装文件并更新 SQLite；打开存储和同步前完成遗留事务。相同 entry 已存在且内容相同时不重复追加；版本不符或恢复时文件已变化返回冲突。删除把原文件及目录元数据保存在 `backup/ai-sessions/`。主库保存标题、分组、归档等管理数据，messageCount 只统计当前路径的用户提问。

原生会话读取每块最多 128 KiB，JS 使用 UTF-8 增量解码；超过 64 KiB 的提交按 64 KiB 原始字节切片暂存，完整重组后提交。模型和 MCP 都使用标准 fetch / ReadableStream 适配原生 HTTP：上下文冻结目标地址与鉴权配置，只允许同源同路径前缀且不跟随重定向。模型 Key 不返回 WebView；公开配置移除 Key 与请求头，Rust 按真实 SDK 请求形状选择鉴权头，显式配置头优先。

设置继续使用 llmProviders / llmUsageSettings，模型转换与桌面同源。

**AI 模型设置**（我的 › AI › AI 模型，设置模块 `ai-models`；`features/settings/ai/`）：上方按功能分配模型（`chat`、`flashcardGeneration`、`speechInputRefinement`，键与桌面一致），下方是服务商列表。「闪卡」单独分配模型，插件宿主的 AI 制卡、草稿生成、生成后保存与复习简答题评判均使用该项，未分配时明确失败，不回退到对话模型；流程见 [移动闪卡接口](/docs/architecture/plugin-portability.md#移动闪卡接口)。添加服务商从 `@tau/ai/catalog` 的内置目录选预设（只列三种受支持协议、有官方地址的服务商），或选「自定义」；两者都先推入 `aiProvider` 页作为未保存草稿，点「保存」才写入，返回有未保存修改时先确认。详情页填 API Key、地址（自定义另填名称与协议）、测试连接（保存后经 `models.verify` 单发），预设模型按目录开关，目录外模型手填 id 与容量。目录含全部内置模型元数据，添加面板与详情页均懒加载，不进首屏包。设置文件不参与数据库同步，手机服务商独立配置。

- **Key 不进 WebView**：凡是把设置交给页面的命令（`read_setting_json`、`ai_settings_mutate`、`plugin_provider_*`、`plugin_tts_mutate`）都经 `ai_settings::public_setting`，删去服务商与模型的 apiKey/headers，加 `configured` 与 `keyHint`（Key 末 4 位，短于 8 位时为空）。原生其他模块直接读完整设置。
- **写入**：只经原生 `ai_settings_mutate`（`src-tauri/src/ai_settings.rs`，`mutate_setting_value` 串行队列，前端经 `enqueueProviderConfigWrite` 排队）：`upsertProvider`（apiKey 缺省保留原值、空串清除；校验 id/名称/http(s) 地址/协议/模型 id 唯一与正整数容量；缺失的 headers 按原值补回；丢弃 configured/keyHint）、`removeProvider`、`assign`（功能白名单，目标须存在）、`setSpeechRefinement`（保留 instructions）。任何写入后清除指向已不存在服务商或模型的分配。返回 `{ llmProviders, llmUsageSettings, speechInput }` 脱敏快照，前端 `mergeAiSettings` 并回设置。普通全量写入由 `preserve_managed_fields` 保留这两个字段。data URL 内联图片和文本可直接准备，纯图片消息不要求文字；新输入或恢复上下文含图时要求模型 input 支持 image，否则在请求前拒绝。单发用户消息的 images 字段与桌面同形。其他附件由调用者的 prepareInput 解析；同步会话不会让另一设备的绝对路径自动可用。

工具默认 manual 权限，没有审批/提问宿主时拒绝对应操作。说明类 Skills 由宿主注册受限 list/read 来源，手动技能需显式选择，脚本不执行；MCP 使用官方 Streamable HTTP 客户端，stdio 返回不支持。历史工具结果不要求本机安装原执行器，仍可按公共工具块投影。运行快照中的 partial 与已提交结果分开，持久化屏障保证工具意图先落盘、结果落盘后才请求下一轮；回执未知时停止本轮，不自动重放写操作。

releaseLibrary / prepareMaintenance / dispose 由宿主显式调用，订阅取消不等于运行取消。工厂实例通过 `bindMobileAiLifecycle` 绑定应用生命周期，惰性单例在首次获取时订阅。进入后台调用 suspend，立即拒绝新生成和会话写入。已登记的发送可凭本次提交标识完成建会话、改名和生成。审批卡的修改意见从确认提交时起受同一规则保护。切库失败且原库仍有效时恢复已登记的远程工具。在途生成继续执行，审批和提问保持等待，运行及会话写入结束后释放连接和租约。回前台调用 resume，撤销仍在等待的暂停，已完成的回复由会话订阅或历史读取展示。后台加载的插件可以登记本地技能和工具，远程 MCP 只保留声明。回前台按保留的 MCP 声明恢复未连接的远程服务并重新发现工具，不重放任务。重复恢复共用在途连接，连接失败不阻止其他服务恢复；插件停用、显式断开和切库撤销声明，迟到连接不能恢复工具。重连更新执行身份，原授权不继承。系统冻结或杀进程时依靠原生已提交数据与事务恢复；历史投影把缺回执工具标为结果未知，纯读取不改写文件，续聊前才补正式中断结果，不自动恢复授权或重跑旧工具。数据库与会话文件的上传、下载和成对安装规则见 [宿主分块同步](/docs/architecture/storage-sync.md)。

## AI 对话

入口为手机紧凑档 `AppDock` 正中 ✦ 按钮与宽档 `AppRail` 中段「AI」项（均受 `MOBILE_AI_ENABLED` 编译期开关控制，关闭时不渲染）：轻点直接推入新对话 `aiChat`（params：sessionId、isNew、prompt），空态（`ChatEmpty`）在建议问题下方附最近 3 条对话与「全部记录」入口，点按最近对话以 `replace` 切入续聊；对话页与对话记录 `aiChatHistory` 均懒加载，会话作用域为 `main-chat`，与桌面主对话同一份，随数据库同步互通。后台生成、待审批或 AI 提问状态由零重依赖的 `services/aiChat/chatStore.ts` 持有，供壳层 `ChatActivityBar` 与入口角标订阅，不把 AI 运行时拉进首屏包；在非聊天、非编辑页面且键盘未弹出时，页面底部浮出回返条直达对应会话（待审批 > AI 提问 > 后台生成中，常态零占位）。

- **控制器**（`services/aiChat/chatController.ts`）：模块级 zustand store 按 sessionId 持有消息、运行状态与等待项，订阅运行快照（已投影的 ChatSessionMessage），收尾后重读会话文件校正；离开页面生成继续，对话记录据此显示脉冲点。新对话首条消息发出时才建会话并以首句命名。每个库一次注册宿主能力，切库时 `releaseChatLibrary` 释放。每轮从 AI 服务读取本库当前工具，合入宿主工具与已就绪的插件内联／远程 MCP 工具；新增、停用和重连后的目录用于下一轮，执行继续经过原有权限、来源与库租约检查。
- **手动 Skill**：输入框「＋ › 选择 Skill」使用公共 BottomSheet 多选当前可用目录，包含仅手动调用的 Skill；目录走 react-query，并按插件来源版本刷新。待发送标签可移除，选择只用于下一条消息，发送后清空，切库重建输入草稿。选择沿用 `TextContent.skills` 写入会话展示条目（内置用桌面目录名，插件用 `包ID:目录ID`），运行前恢复来源限定 ID 并传给 `runs.start.skillIds` 注入正文；重新生成从原用户消息取回选择。自动 Skill 目录继续由服务提供；来源失效时拒绝使用，脚本不执行。
- **Skill 与 MCP 管理**（`features/aiCapabilities/`）：入口在「我的 › AI」的 Skill 与 MCP 服务器两行，另有聊天「选择 Skill」底部的「管理 Skill」，以及插件详情「此插件提供」的 Skill / MCP 胶囊。只管理、不编写：Skill 按内置、插件提供、Skill 包分组，使用方式为自动 / 仅手动 / 停用；MCP 按我添加的、Tau 自带功能组（笔记与搜索、卡片/文章与日记、项目与双链、番茄专注、待办与日程、闪卡与复习诊断、页面与上下文、网络与视觉、图片生成，分组定义在 `services/aiChat/tool.ts`）、插件提供分组，可整组或逐个工具关闭，`ask-question` 不可关。偏好存本机 `ai-capability-preferences`（zustand persist，按数据库分区，不进同步）：服务的 `skillPolicy` 在运行前按偏好过滤 Skill 目录并覆盖仅手动标记，控制器组装 `toolIds` 时剔除关闭的来源与工具，均对下一轮生效。
- **自定义远程 MCP**：只支持 Streamable HTTP。管理页顶栏「＋」提供「手动添加服务器」（`aiMcpServer`）与「粘贴 JSON 导入」（`aiMcpImport`）两路入口；JSON 导入由 `services/aiChat/mcpJsonImport.ts` 兼容 Claude Desktop / Cursor（`mcpServers`）、VS Code（`servers`）、裸映射表与单对象，自动跳过 `stdio` / `sse` 与不合法项并标出同名覆盖。配置存 `setting.json` 的 `mcpServers`，由原生 `ai_mcp_servers_mutate` 串行写入；请求头值只在原生侧，页面拿到的公开视图只有请求头名称，普通设置提交保留原值。连接时页面只传服务器 id，原生 `ai_custom_mcp_context` 从设置读取地址与请求头建网络上下文，停用或删除的服务器拒绝建上下文。控制器在对话或管理页首次需要工具时按设置快照同步连接，配置变化重连、停用或删除断开，切库随 `releaseChatLibrary` 断开；读取 Skill 目录不触发连接。
- **宿主工具**（`services/aiChat/`）：工具名、入参与桌面同名同义，描述写明手机端差异。只读：`get_current_date`、`search_knowledge`（FTS5 全文检索，无向量）、`get_content_markdown`（返回可编辑快照 `snapshotId` 与 `documentHash`）、`resolve_entity_content_id`、`find_content_ranges`（`exact` / `normalized` / `fuzzy` 与上下文消歧）、`sql_query`（原生 `ai_sql_query`：query_only + 只读语句校验 + 进度回调超时，规则与桌面一致，错误串 `CODE: message|hint`）、`query_diary`、`query_todos`（支持独立待办、笔记正文待办 `document` 与 `all`）、`query_calendar_events`、`query_task_directories`、`get_task_object`、`query_todo_occurrence_states`、`query_task_operations`、`flashcard_query`、`flashcard_prepare_practice`、`pomodoro_query`、`get_current_context`、`open_app_target`（校验目标存在并返回对话内入口卡载荷，不自动推页离场）、`get_app_info`。写入包括正文块级与全文改写（`apply_content_edit_operations`）、卡片/文章/日记（`create_card` / `delete_card` / `set_card_pinned` / `update_card_tags` / `create_diary_moment` / `manage_diary_segment` / `create_article` / `delete_article` / `update_article_title` / `set_article_pinned` / `update_article_tags`）、项目与双链（`manage_project` / `create_project_document` / `update_project_document_title` / `update_project_document_tags` / `delete_project_document` / `link_to_project` / `move_project_document` / `add_content_link` / `remove_content_link`）、番茄专注（`pomodoro_control`，不含桌面白噪音 `set_sound`）、待办与日程（`create_todo` / `update_todo` / `set_todo_completed`（含周期单次实例与正文待办） / `delete_todo` / `create_calendar_event` / `update_calendar_event` / `delete_calendar_event` / `manage_task_directory` / `manage_task_relation` / `set_todo_recurrence` / `update_todo_occurrence` / `undo_task_operation`）、闪卡管理（`flashcard_manage`）、图片生成与编辑（`generate_image` / `edit_image`）。执行类工具有 `http_fetch` 和 `read_image`。另注册 `ask-question` 与内置 Skill 来源（`@tau/ai/skills/internal`，与桌面同一份正文）。
- **正文修改**。预演和审批按单次执行身份绑定。只有未绑定协作且具备文档身份、来源、修订和内容契约的正文可写。`dryRun` 仅预演。基准快照漂移时，只把能唯一定位的未变块上的编辑或全文首尾插入应用到最新快照。漂移或改动比例超过 50% 时须逐次确认。审批后再次漂移会拒绝提交。修改与撤销都在原生事务中复核协作绑定、资料库代次和正文版本。
- **任务写入与撤销**。待办和日程的复合写入在同一事务内保存主体、规则与提醒。可撤销操作的回执按本机资料库名和代次保存，记录实际修改前的状态和写入后的修订。撤销时在事务内复核目标与关联数据。新建目录仅在未变化且仍为空时可撤销。删除清单或日历逐次确认范围，执行时重新核对目录与成员。重复规则按生效日分段，生效日不能晚于今天，首次重复可用 `rule.startDate` 指定未来起点。实例改期以原始日期和规则分段定位，按本地日期 `YYYY-MM-DD` 排期。
- **外部请求与读图**。原生 `ai_http_fetch` 对每一跳检查地址、绑定解析结果、限制时长和响应大小。禁止 HTTPS 降级及跨源转发写请求或请求体，跨源读取移除调用方提供的全部请求头。`http_fetch` 文本响应上限为 2 MiB。远程读图和 HTTP 读取的会话授权按工具、方法和来源（协议、主机、端口）区分。除 GET、HEAD 外均须逐次确认。`read_image` 在读取前校验模型视觉能力，本机资源和内联图片无需网络授权。支持 PNG、JPEG、WebP 和 GIF，单张上限 10 MiB。原图仅作为本轮模型输入，历史保存摘要、资源引用或小缩略图，回看历史不重新请求远端。
- **公共聊天区**。普通聊天、笔记提问、书内伴读和音视频笔记使用同一个 `ChatWorkspace`，共用输入、消息渲染、模型、分支、消息操作和 `useChatSession`。全屏页处理路由和分享转交，嵌入面板由宿主提供可用高度、来源、快捷问法与历史入口。书籍和音视频通过 `LinkedChatWorkspace` 和 `useLinkedChatState` 共用关联历史、选段转交和按会话保存的内存草稿。关闭面板不停止运行。
- **发送与回执**。点击发送即清空已提交的输入，以本轮运行 ID 显示本机待发消息。首个运行投影替换待发气泡，持久历史不含临时消息。启动失败时恢复未继续编辑的草稿，若已另写则保留新稿并允许单独重试原消息。分享与选区转交在输入受理后才消费。
- **关联对话**。电子书、PDF 和音视频笔记在 `main-chat` 中对话，用 `entity_lineage` 的 `discussed_in` 从来源关联到 `chat-session`。输入受理后复核资料库、来源和会话，幂等登记关联，失败时仅重试关联。按更新时间查有效会话，保留当前选择，删除来源不删除普通会话。
- **音视频笔记**。发送时将音视频身份与本轮时间位置固定在 `TextContent.media`，当前笔记沿用整篇引用，视频帧沿用聊天图片附件。选段使用首句时间，截帧使用取帧时间。转录工具 `search_media_transcript` 和 `read_media_transcript_range` 限定本轮的资料库、会话和媒体来源，按关键词或毫秒区间读取，无时间戳的纯文本按字符偏移续读。回答中的时间点按对应用户消息的来源跳转。
- **电子书伴读**。发送时将书籍身份、位置和可选标注固定在本轮 `TextContent.reading`，模型输入展开阅读材料，用户气泡显示原话和可跳转的来源。普通聊天续写不附加新的书籍材料。
- **书籍工具**。普通聊天和书内伴读共用「笔记与搜索」下的 PDF 与 EPUB 只读工具。工具定义、参数、返回值和原文引用协议由 `@tau/shared/src/book-tools` 维护。移动端按当轮资料库和目标 ID 读取，伴读对当前原书额外核对创建时间、来源和内容哈希。正文检索按关键词进行，阅读器引擎读取 PDF 文字层和目录，Foliate 读取 EPUB 书脊与章节，按调用释放文档。书签、标注直接读主库，原件未下载时仍可单独查询。回答中的原文引用沿用阅读器的身份校验与跳转。
- **就近提问**（`features/aiChat/pages/aiContentChat.page.tsx`）：`ContentDetailPage` 传入 `aiContext`（卡片、文章、项目文档、日记由各宿主页给出）时，顶栏出现 ✦（整篇提问），阅读态选区标注条最前多出「问 AI」（选中片段提问）。两者推入整页就近对话 `aiContentChat`（按 contentId 去重）：会话作用域 `content-chat`、domainRef `content:<contentId>`，同一篇从内容入口再次进入续上最近一次；跨页回返优先回到栈内原实例，原实例已退栈时携带来源与明确的 sessionId 恢复，不重新选择最近会话。首次在首条消息发出时才建会话，标题为「关于「篇名」」。页面复用 `ChatPage`（传 `content`）：输入框上方预置整篇 / 片段引用与快捷问法，顶部原文条（`SourceBar`）点按就地展开正文片段并高亮选中原文，不显示「新对话」。对话记录不分作用域取页、只留 `main-chat` 与 `content-chat`，后者显示「来自笔记」。
- **引用与附件**：引用沿用 chat-core 的 `TextContent.mentions`（`MentionRef` 增加 `diary` 类型与 `quote` 标记：选中片段的原文放在 previewText）。对话页输入框都可 @（按钮或输入 `@`）经内容引用选择器加整篇引用；＋ 面板提供拍照 / 相册（压到长边 1568px 的 JPEG data URL，一次最多 4 张，模型不接受图片时提示换模型）与引用笔记。服务的 `prepareInput`（`services/aiChat/mentions.ts`）把引用展开成正文前缀：片段给原文，整篇只给身份并提示用 `get_content_markdown` 读取；会话 display 条目保留原始消息，历史里用户消息上方显示引用条与图片。
- **界面**：消息与 Markdown 复用 `@tau/chat-ui/conversation` 的 `MessageView`；工具与思考的展示是移动端自己的 `features/aiChat/tools/`（经 `renderToolGroup` / `renderReasoning` 接入，不改共享的 `ToolCallRow`）。`features/aiChat/interactions.ts` 是工具交互宿主（等待项按原对象缓存视图，满足 useSyncExternalStore 的引用稳定），不登记共享的桌面提问卡。
- **工具展示**（`features/aiChat/tools/`）：相邻工具调用按执行顺序逐条展示、不合并。`presenters.ts` 给每个宿主工具定类别图标、「动作 + 对象」标题（搜索笔记「同步」）、右侧结果数（5 篇）与写入动词，并向 `interactions.ts` 提供 `isWriteTool` 判定确认风险文案；插件与 MCP 工具回落为插头图标 + 可读工具名。`ToolTimeline` 分流：查询类与其余工具是一行（`ToolRow`，40px，淡墨线条图标无底色，相邻行之间一段竖线，失败 / 重试 / 拒绝 / 中断留在原位并附一行说明；`read_image` 成功时在行尾带缩略图，非视觉模型拦截时在行下附降级切模型卡），点行升起 `ToolDetailSheet` 底部面板——搜索结果、读取的笔记、正文定位/查找/Diff、只读查询（SQL + 横滑表格）、日记、待办（含正文待办跳原笔记）与日程列表、清单/日历目录、任务详情/周期记录/操作回执、番茄统计/预设/记录、网络请求响应/错误、视觉读图预览（支持全屏看图）、当前上下文与应用信息按手机端页面样子画，结果行打开引用预览或推入对应详情页，底部折叠「原始数据」（格式化输入输出，可复制）；写入成功及动作入口（`flashcard_prepare_practice`、`open_app_target`）出 `ResultCard`（待办/日程/元数据变更只列变了的字段并划掉旧值，含重复规则与提醒标签；`apply_content_edit_operations` 展示变更统计、查看全量 Diff 与带冲突校验的撤销；新建卡片/文章/项目文档/日记支持内联改标签与撤销写入，`pomodoro_control` 在目标会话运行中时实时倒计时并提供暂停/继续与进入专注，`add_content_link`/`remove_content_link` 及 `manage_task_relation` 显示可点双端，删除整条划掉）；等待确认出 `ApprovalCard`（入参由 `approvalPreview.ts` 结合本机数据翻译成字段、标签 Diff、双链端点、正文 Diff 预览与全量 Diff 抽屉、HTTP 请求来源/脱敏头/请求体预览或富文本草稿预览并支持「提意见修改」，删除/破坏性动作及快照漂移按具体状态动态标红并提示影响范围，「本次对话不再询问」按工具审批策略决定显示与作用域）；`ask-question` 出 `QuestionCard`（50px 整行选项，多题分页，作答后收成只读问答卡）；图片生成 / 编辑读公共 `openai-image-result` 载荷，生成中占位、完成后原地出图，点开全屏黑底左右滑看。插件注册了自己的渲染器时照常交给渲染注册表。卡片与面板内的块与容器同底色，只用 line-1 描边区分。思考行（`ReasoningRow`）与工具行同一样式，点开在行下展开。展示所需的额外字段走工具结果的 metadata、不进模型上下文：元数据更新带 `before`；`get_content_markdown` 结果带 contentId 所属实体 `entity`（类型、id、标题，卡片取正文首行）；内容双链带双端 `fromEntity` / `toEntity`；`apply_content_edit_operations` 带 `contentEdit`；`read_image` 带 `imagePreview`。
- **输入区**：右侧一个位置三态：生成中为停止、有字（或打字模式下有图片）为发送、否则为语音 / 键盘切换。语音模式与微信一致：点麦克风只切换，输入框换成整条「按住 说话」（复用听写手势与沉浸区，上滑取消，松手发送，不经语音整理），切到语音或输入框失焦时立即释放尚未兑现的键盘预留；点键盘图标时同步显示输入框并完成键盘避让，再在当前点击内聚焦（preventScroll），聚焦失败立即释放预留。聊天页全屏背景与随键盘缩放的内容外壳分离，切换期间背景始终覆盖底层页面。输入区带 `data-kb-optout`：它由外壳贴在键盘上沿本就可见，参与自动露出会对它 scrollIntoView 把整页卷上去。键盘未弹出时点按输入框，在 touchend 取消系统默认聚焦，同步 reserve(预计键盘高度) 收起外壳、再 releaseWhenKeyboardShown 并在同一手势内程序聚焦（位移超过 10px 视为滑动不接管）：键盘升起前输入框已在其上方，iOS 不再平移可视视口把顶栏推出屏幕；不能在 pointerdown 就收起外壳，否则输入框在抬手前移走，iOS 与 Android 的 WebView 都按原落点命中别处而不聚焦，预留超时后输入区又落回；上滑阅读时停止跟随并出现「回到最新」。副标题为当前模型，点按只为本会话切换。下排「引用笔记」后是思考强度胶囊（`useThinkingLevel`）：可选档位由 `@tau/ai/models` 的 `thinkingLevelsOf` 按模型真实能力给出（目录命中用 pi 的档位，目录外按「推理」开关给通用四档），只有一档时不显示；所选档位存本机 localStorage、所有对话共用，没选过取模型设置的默认档，随发送与重新生成写入 `runs.start` 的 `thinkingLevel`。档位文案与桌面同源（`@tau/shared/chat-core` 的 `THINKING_LEVEL_OPTIONS`）。未给「对话」分配模型时显示引导；运行错误按鉴权 / 余额 / 限流 / 网络给出下一步。

闪卡宿主工具与番茄控制工具在一次执行内固定资料库名与原生代次，每次 IPC 前后复验取消信号与本机写入上下文；笔记结果卡的撤销与改标签同样固定资料库身份并在异步边界复验。Rust 在持有活动连接守卫时校验相同身份，再执行读写。番茄结果卡的暂停、恢复与自动结束还会核验目标会话身份。

### 闪卡简答题评判

复习简答题时，有文字作答且已分配「闪卡」模型才在翻面后请求 AI 评判，使用 `llmUsageSettings.flashcardGeneration`，不回退到对话模型。`services/flashcardJudgement.ts` 通过本机 AI 的 `generation.start` 无工具单发，不创建聊天会话；提示词、结果类型与 JSON 校验共用 `@tau/ai/flashcards`。界面展示 1–10 分、总体评价、亮点、遗漏与建议，6 分及以上显示回答正确，最终复习评分仍由用户选择。空答、未配置及失败时保留自评，未评判不预判为正确，自评的正确率按用户选取的复习评分计算。换卡、模型分配变化、切库及卸载中止在途请求并丢弃迟到结果，失败可重试。

### 图片生成与编辑

`MobilePluginRuntime.images` 通过内部 `@tau/plugins/images-host` 注册图片提供方，接受 `target: "images"` 的插件设置。`services/plugin-images` 固定当前工作区与宿主代次；单次任务冻结账号配置与模型，调用者取消、插件停用或宿主重建会终止等待并拒绝迟到结果。

「我的 › AI › 图片生成」（`settingsModule: image-generation`）选择当前账号，插件设置页管理账号列表，`imageAccount` 页面填写账号名称、模型 ID 与插件声明的连接表单。配置与桌面同构，保存于 `imageGeneration.providers/currentProviderId`；原生 `plugin_images_mutate` 串行原子保存，保存账号不改变选用，选用核对账号快照，删除正在使用的账号清空选择。普通设置提交保留此受管理字段，迟到回写不能覆盖其他设置或切换后的数据库。

宿主工具 `generate_image` 与 `edit_image` 调用同一图片服务。生成支持单次尺寸、质量、格式、背景与数量参数；编辑可传应用内资源路径、HTTP(S) 图片地址或图片 data URL，省略地址时读取当前用户消息附件，也可用从 1 开始的 `image_indices` 选择附件。当前消息无图时不回退更早附件；继续修改生成结果时使用上次返回的资源地址。两类任务沿用桌面的 read 风险级别和公共 `openai-image-result` 载荷，聊天工具显示继续使用既有公共投影。

参考图和输出只接受 PNG/JPEG/WebP，最多 16 张、总字节最多 128 MiB。本机参考图经 `read_image_resource` 校验工作区、应用目录边界、体积与文件格式；远程参考图使用当前宿主原生 fetch，并有界读取响应。结果经现有分块资源上传保存，上传开始校验发起数据库，每步检查取消；原生租约拒绝切库后写入。工具结果只包含图片地址、文件名、MIME 与服务商改写的提示词，不返回图片二进制或账号凭据。

## 预加载与 DevTools

- `navigator.preload(key, params)`：按页面 `data` 声明预取 query 缓存（不挂载组件），
  高概率跳转（首页→详情）提前调用，push 后数据秒显
- `RouterDevTools`（`src/router/devtools/`）：开发模式右下角面板，可视化
  screen/overlay 栈与 query 缓存（总数/stale 数）；生产构建零引入

## 安全区与键盘避让

iOS 与 Android 共用可见区模型，布局变量只有一个写入方。原生层提供系统安全区和键盘事件，`KeyboardViewportProvider` 统一写入键盘高度、视口顶部与可见高度；页面和公共组件消费派生值，不各自读取 env 或订阅原生键盘。

Android 保持原生 WebView 滚动位置为零，正文滚动和光标露出由内部容器承担；iOS 使用 visualViewport 并保留可视视口偏移。可见高度兼容系统已缩短 WebView 的情况，不能重复扣除键盘。

安全区变量来自系统 env 与原生 inset 的合成。键盘出现时页面底部安全区归零，底部浮层使用键盘与安全区的较大值；工具栏、标注条和 PanContainer 只报告各自遮挡，不叠加计算相同区域。

普通页面在滚动内容末尾预留安全区与面板遮挡；固定底栏自行承担安全区时不再重复追加。插件页面由宿主在滚动区外预留，插件仅在可用容器中布局。安全区、外壳与滚动容器的类名接线见 [移动页面与浮层开发](/docs/guides/dev-mobile-pages.md#安全区与键盘)。

iOS 原生输入辅助栏由启动服务统一处理，前端配件栏复用键盘边界。页面缩放、原生辅助栏与键盘聚焦由宿主策略控制，业务不自行切换 WebView 类或补偿页面位移。

## 编辑器配件栏与键盘预留

正文与闪卡的宿主节点保持跨端相同的类型、owner 和版本契约。宿主交互由 `IEditorInteraction.touch` 声明，移动端承载触屏操作，不能通过换节点类型实现平台分叉。

`MobileEditorBottomToolbar` 是展示层，`useMobileEditorToolbarController` 管理动作、选区与面板，宿主提供只读状态、可见动作和 Portal 容器。编辑上下文按 void 内部输入、展开选区、媒体或源码块、内容引用、表格与通用模式分派；上下文必须属于当前编辑器。

`KeyboardViewportProvider` 将真实键盘与临时预留合成同一有效高度。配件面板占用键盘区域时先预留再收键盘，回到输入时聚焦并等待真实键盘接管后释放。页面不感知切换细节，失焦、退出、取消和卸载必须释放无效预留。

面板动作使用打开时保存的选区，动作后更新该选区；异步插入、替换、TTS 和媒体上传通过 submission 捕获原位置与节点身份。只读、换源、节点替换或外部修改使旧操作失效，不能按过期下标覆盖新内容。

阅读态与编辑态复用同一编辑器，强制只读独立于用户选择。用户手势中的选区恢复与聚焦交付由 controller 统一处理；阅读标注、块选择和配件栏互斥展示，权限失效时退出写入模式。

内容引用预览按身份缓存并懒加载正文，协作者无本地读取权限时不查本机库。更换引用只改变目标，解除引用保留显示文字；打开目标的定位经来源路由服务处理。

顶层块选择、拖动与整理结构由宿主控制器负责。批量动作按当前节点引用重新定位并合并撤销；复制分配新节点及任务身份。整理面板持有打开时快照，外部结构变化后拒绝应用旧顺序。覆盖层不改变编辑器文档 DOM 和内容模型。

媒体与源码块通过公共扩展和 `@tau/editor-source-view` 接入。宿主选择触屏编辑形态，源码输入、草稿提交及失效守卫保持公共契约；编辑器实验页只用于隔离诊断，不作为产品能力或验收结论。

组件选项、按钮顺序和尺寸以 `features/cards/editorToolbar/`、`readingMode/`、`blockSelection/` 与 `outline/` 的实际实现为准，不在架构文档逐项登记。

## 主题与样式

移动端与桌面共用 `@tau/themes` 的主题族、明暗和颜色契约，运行时及首帧使用同一偏好解析。手机只在 `src/styles.css` 覆盖适合触控与阅读的布局和字号尺度，不另建颜色变量或主题块，见 [设计系统](/docs/architecture/design-system.md)。

正文、公共控件与插件使用相同的主题作用域；输入框、搜索和阅读容器由本端公共组件承载。外观设置通过服务桥传入编辑器，不改写文档数据。语言与主题变化不重建编辑会话。

## 同步与图片附件（设置）

启动恢复页和同步中心共用[增量同步恢复流程](/docs/architecture/database-replication.md#传输与界面)。业务结构迁移和本机捕获就绪后即可读写，后台接续同步升级。启动时无法安全迁移或捕获本机写入的资料库不挂载业务页面，保留只读浏览卡片、切换本地资料库与反馈入口。

同步入口为设置「数据 · 同步」，保留状态卡、版本检查、数据库新建与切换、整库覆盖和资源文件进度。上传入口为「数据 · 图片与附件」，保留目的地卡、本地保存、压缩开关和最近上传结果。数据库成功后继续触发资源文件同步；资源仍只增不删，失败保留真实错误。

数据库上传与下载通过本次命令的 Tauri Channel 推送 `SyncProgress`（`{ value, status }`，status 的结构见[宿主分块同步](/docs/architecture/storage-sync.md#分块传输与重试)），`useSyncSettings` 在应用壳层持有同一份同步进度，同步中心与整库覆盖页消费该快照；切页不取消传输，返回可继续查看，命令结束后清理通道回调与进度。两端使用公共 `ProgressStatus` 展示百分比和当前阶段；具体计数口径见[宿主分块同步](/docs/architecture/storage-sync.md#分块传输与重试)。

服务列表由当前插件会话的同步/上传注册表生成。syncProvider/uploadProvider 按插件 ID 区分页面，挂载插件通过 settings.register 声明的组件；未启用或未安装时保留已保存配置，按[插件分发模式](./plugin-portability.md#ios-内置分发)引导进入「内置插件」或「插件中心」。服务名称来自注册声明，宿主没有服务商配置分支。服务页以局部 PortalScope 承载插件浮层，UiHostProvider 将 Dialog 返回交给当前 Page；页面隐藏时浮层随作用域隐藏，不遗留到其他页面。

服务页按插件声明的 form 渲染表单（分组行、上标签下值，选择字段推入全屏选择层并接入返回仲裁），顶栏「保存」显式保存，有未保存修改时返回先确认；保存经固定工作区的原生配置命令只写配置，不改变选用状态，同步服务保存后读取一次云端版本作为连接测试。同步中心「同步到」与「图片与附件」的「更换位置」推入服务列表页：点已配置的行即切换，点 ⓘ 进服务页。同步服务选用先探测云端，有已有数据时按原流程确认；上传选用保留真实上传与回读测试，地址不可读时禁止使用。测试文件使用宿主唯一命名，可能在远端留下小型测试图片；不要求插件实现固定对象覆盖。选用复验测试时的配置，字段变化后必须重新确认。作者不感知这些宿主行为。

各插件独立管理账号、仓库/存储桶和路径，不保留集成账号页面。仅接受当前独立配置，不转换旧账号或资源账本；具体包事务与执行边界见[跨端插件宿主](/docs/architecture/plugin-portability.md)。凭据不放主库 plugin_kv。

字段压缩继续使用 imageBed.enableCompression，控制 WebView 预压缩与原生图片处理；本地 resources 保存和缩略图、远端资源缓存仍由原生提供。上传结果按真实插件 ID 记录，切换目的地后不展示旧服务的结果。资源同步列表每次展示 30 条，继续使用既有筛选与停止/重试操作。

## 设置文件

`setting.json` 由 `src-tauri/src/setting.rs` 的 `load_or_init_setting` 读取，读取永不因内容拒绝：解析失败或根节点不是对象时从默认值重建；类型不符的字段（`SHAPE` 表）、旧内置服务账号与配置（`provider_settings::heal`）、不合当前结构的语音账号与选择（`tts_settings::heal`）被剔除，服务选择回落到插件（同步）或本地（上传、发布），随后补齐默认值。发生改动时先把原文件写成 `setting.json.<uuid>.bak`（0600），并记 warn 日志列出改动字段。严格校验 `validate_setting_shape` 只用于保存，写入不合规内容仍返回 `SETTING_INVALID`。

启动时先检查数据库登记。全新设备停在命名页，卡片查询、引用索引、字体读取和文件日志在用户建库后启动。登记缺失时从本机恢复：已有旧 `data.db` 时优先打开，只有一个主库时直接打开，其他多库情况由用户选择。设置中保留旧版按大小写区分的登记及各自版本。

新建库保存在 `.editor/libraries/<规范名 UTF-8 的 SHA-256>/`，目录中的 `name` 保存完整规范名。主库文件使用该名称；当名称与 SQLite 附属文件后缀合计超过 255 个 UTF-8 字节时，本地文件使用 `data.db`。AI 会话和安装日志也随该目录隔离。旧主库沿用原路径；派生 SQLite 索引统一位于主库同级的 `indexes/` 目录，可由主库重建。云端目录仍按含后缀且保留大小写的规范名计算摘要，数据库分块清单的负载文件名固定为 `data.db`。界面仅在展示时去掉一次后缀。

切换活动库会丢弃旧库的页面查询缓存和版本快照。新库的插件宿主就绪后再查询云版本，旧会话的响应不能写回。整库传输、资源同步和活动 AI 运行期间禁止切库。

手机只能删除非当前资料库。列表和删除预检共用本机同步状态，已有覆盖版本或可核实的配对副本才允许免输库名。提交复核预检时的文件身份、代次和删除范围，只清理实际存储位置的所属材料。其他资料库仍在使用或无法排除共用的附件、旧版全局资源和独立备份保留。

本机删除先持久化相对路径清单并暂存文件，在同一次设置原子替换中注销条目并记录删除凭据。启动补登记前先恢复未完成的操作。未提交时原位还原，遇到冲突保留两份材料。已提交时仅清理暂存。页面直接接纳删除回执中的活动库与列表，拒绝旧列表查询的迟到结果。

移动端原生插件桥要求 Tauri 至少为 2.11.3：插件命令回调与 Channel 发送先释放内部注册表锁，再向 WebView 返回结果，避免 iOS 主线程与后台回调互相等待。Rust、API 与 CLI 的具体版本以移动项目清单和锁文件为准。

## 插件宿主

AppShell 按资料库作用域装配插件，页面和设置复用 router 的身份、保活、返回与守卫。包格式、权限、私有存储、AI 接口与源码组件的权威说明见 [跨端插件宿主](/docs/architecture/plugin-portability.md)，本篇不重复登记作者 API 和安装界面。

插件会话异步启动，不阻塞首屏。插件页面通过 `PluginPageShell` 统一承担安全区、键盘可见区与局部 Portal，宿主不探测插件 DOM。今天页卡片及其浮层随首页 Activity 保活与隐藏，系统返回由所属页面仲裁。

`context.events` 消费本机 `plugin_event_log` 与 `data_change_log`，不以同步业务表 `operation.id` 作游标。连接级 TEMP 观察器覆盖实体、记录、关联、正文拥有者与其他 SDK 对象；日志仅保存身份、拥有者、类型和写入来源，事务回滚不送达。回放安装上下文标记 sync，本机插件写入在事务中保留 pluginId，其余为 app；待办、日程和目录仅区分 app / sync。日志有界裁剪，落后水位或 Join / Rollup 整库安装返回 reset，后者为 sync。WebView 复用带资料库代次校验的 replica-notices，在远端提交后立即唤醒消费，轮询与前台恢复负责补获。

普通正文使用同一插件快照装配扩展和 codec；跨域网络及原生能力由宿主服务注入。页面隐藏、切库、撤权与停用按插件运行时终结旧操作，不因返回页面而复活失效提交。

云端覆盖的写入门禁、请求排空和页面失效归 `services/database-runtime.ts`；正文写入上下文固定原库与持久代数，候选安装前换代，旧任务在最终事务中被拒绝。数据库、资源和会话文件的对象布局见 [宿主分块同步](/docs/architecture/storage-sync.md)。

## 全局提示

所有提示使用 `@tau/ui` 的同一 toast 队列，移动端只保留调用形态适配与宿主外观。插件、编辑器和公共包的提示由同一 ToastHost 显示；相同 ID 原位替换，进行中提示沿 loading 到 resolve/reject 的既有状态转换，不另建提示队列。

## 提醒与系统通知

待办、日程、正文待办的提醒与倒计时番茄结束都用本地系统通知，不经推送服务器；提醒数据与桌面共用 `item_reminder` 口径（见[桌面提醒](/docs/architecture/desktop/home-features.md#提醒)），Rust 命令在 `src-tauri/src/database/reminders.rs`（`reminder_list / reminder_set / reminder_upcoming`）。

- **范围**：截止任务（按所有已选偏移量排期）、周期待办（`remind_before` 为当天时刻，逐个未打卡实例提醒，实例与日历物化同源 `recurring_occurrences`）、独立日程（待办安排出的日程跟随待办）、正文待办（`taskReminder.at`；排除文档、已提升为独立待办、已勾选或已完成的实例不提醒）。有「排除节假日」规则时才取节假日，取不到按无节假日排期。
- **原生插件**：`plugins/local-notify`（Rust 只注册，命令直通原生）+ `native-notify/`。Android 用 AlarmManager，有「闹钟和提醒」授权时番茄使用可唤醒设备的用户闹钟，其余提醒允许空闲时准点触发；无授权时可延后。到点通知使用「待办提醒 / 日程提醒 / 番茄专注」渠道，进行中的番茄使用独立静默渠道「番茄计时」；排期存 SharedPreferences，开机、应用更新、准点授权变化后重排。状态栏小图标 `ic_stat_tau` 是应用图标的单色剪影（按系统要求只取 alpha）。iOS 用 UNUserNotificationCenter，通知图标即应用图标。
- **排期**：`features/reminders/scheduler` 取 14 天内的提醒，加上进行中的倒计时番茄（按剩余时长算到点时刻，循环番茄每个阶段一条），整体替换系统排期（iOS 系统上限 64 条，只排最近 50 条；Android 200 条）。Android 的番茄排期由原生同步 Rust 活动状态后立即替换，页面的合并排期仅更新其他提醒，避免旧页面快照覆盖已结算的阶段。启动、回到前台、影响提醒的写命令（含番茄开始 / 暂停 / 继续 / 结束 / 跳过休息 / 继续下一阶段与正文保存）之后合并重排（`changes.ts` 按命令名识别）。别的设备新建的提醒要同步下载后才会排进系统。
- **按钮**：每条通知带 `actions`——`complete`（单次截止任务：「完成」会拉起应用后勾选）、`ack`（日程、周期实例、正文待办：「知道了」只关通知）、`none`（番茄）；前两种另有「N 分钟后」，原生直接重排，键为 `<owner>:snooze`，事项完成或删除后的下一次重排撤销。点通知本体打开对应待办 / 日程 / 正文（定位到该待办）/ 番茄页。点击与「完成」先入原生队列，`ReminderHost` 收到信号或回到前台时 `take_actions` 取走处理，冷启动不丢。
- **前台**：Android 通知插件直接观察宿主 Activity 的生命周期，熄屏时按后台处理，不依赖 Tauri 转发插件回调。应用在前台时原生不弹系统横幅，改发 `delivered`，由 `ReminderHost` 显示顶部横幅（应用图标 + 按钮同上 + 查看）；已在番茄页时不叠番茄横幅（页面自己展示完成态）。设置里可关掉横幅，改为前台也弹系统通知。
- **即时通知**：插件另有 `post` 命令，立即发一条不排期的通知、不进排期表（当前用于[反馈回复](#日志与反馈)），应用在前台时照常弹系统横幅。点击同样进入原生动作队列，`ReminderHost` 取到 owner 为 `feedback` 的动作时打开对应对话。
- **番茄**：会话在 Rust 内存里，应用进程被系统回收时会话丢失，已排期的通知仍会响。倒计时会话收尾时专注时长封顶为预设时长，结束时刻记为到点那一刻。循环预设（轮数 ≥ 2）的阶段同样在 Rust 内存里（`pomodoro_cycle.rs`，口径与 `packages/shared/pomodoro-cycle.ts` 一致）：每次命令调用先按真实时间结算已到点的阶段，到点的专注按到点时刻落库（带 `cycle_id / cycle_round`），自动接续的下一阶段从上一阶段到点那一刻起算；「等我确认」时停在到点处。排期给每个阶段到点各排一条通知（等确认时只排当前阶段）。iOS 在 WebView 挂起后由系统通知提醒，回到前台才结算。阶段提示音是本机设置（localStorage），前台时用共享的 Web Audio 合成音尽力播放，后台由通知声音提示。
- **Android 番茄实时横幅**：`features/reminders/pomodoroLive.ts` 在启动、番茄写命令、切库与恢复前台时读取 Rust 的 `pomodoro_get_live_snapshot`（含 `boundTitle`），经 `sync_pomodoro_live` 推送给 `PomodoroLiveService`；无会话或通知权限关闭时收起。前台服务在通知栏与锁屏显示系统计时器，副标题优先展示绑定的待办或日程标题、未绑定时回退预设名，提供暂停、继续、结束、跳过休息和等待阶段的开始操作；点击本体进入专注页。Android 16 获授实时更新权限时请求 Promoted Live Updates，否则使用自定义通知。后台按钮与到点结算通过 `PomodoroLiveBridge` 的 JNI 直接调用 `pomodoro_live.rs`，沿用 Rust 活动会话与 SQLite，不依赖 WebView；原生按返回的活动快照刷新横幅、只重排番茄闹钟，并通知前端失效查询。Android 8 及以上有准点授权时，番茄闹钟直接启动前台服务，另排可在空闲时投递的备用广播；其他情况走广播。服务、广播和进程内到期回调原子取走排期，避免重复提醒。进程被回收后，闹钟冷启动服务仅投递已排期提醒，不恢复会话或清空后续阶段。
- **偏好**：`setting.json` 的 `reminders`（本机，`features/reminders/settings.ts`）——新建截止任务 / 日程 / 全天日程的默认提醒（todo 在任务刚成为有截止时间的截止任务且没有提醒时由 `useTodoStore` 套用，日程在新建表单初始化与切换全天时套用；AI 工具新建的任务不套用）、稍后间隔（5–60 分钟，随排期写给原生，原生按钮在应用未运行时也用它）、前台横幅开关。
- **权限**：首次在 `ReminderSheet` 勾选提醒时先说明再请求系统权限；被拒后面板顶部提示去设置。设置 › 提醒与通知显示授权状态、Android 准点授权、已排期数量与上述偏好。Android 另显示系统可查询的后台限制和电池优化状态，番茄通知渠道静音或上次系统提醒明显延迟时提供设置引导。

## 外部打开 Markdown（导入预览）

Tau 注册为 Markdown 的打开方式，微信等应用「用其他应用打开」`.md` 时可选 Tau；文件进入只读预览页 `markdownImport`（`features/markdownImport/`），由用户选择存为卡片、存为文章或加入项目（项目根目录文档），导入后 `replace` 到对应编辑页。

- **注册**：iOS 在 `src-tauri/Info.ios.plist` 声明 `CFBundleDocumentTypes` 与 `net.daringfireball.markdown` 导入类型（构建时 Tauri 合并进 gen 的 Info.plist），`LSSupportsOpeningDocumentsInPlace=false`，系统先复制进 `Documents/Inbox`。Android 在 `gen/android/.../AndroidManifest.xml` 给 MainActivity 加 `ACTION_VIEW` 过滤器；微信传来的 `content://` 无扩展名、MIME 常为 `application/octet-stream`，故放宽到 markdown / text/plain / octet-stream，再按文件名判定。`gen/` 整体被忽略，该清单与 `MainActivity.kt` 均以 `git add -f` 入库。
- **交付**：Android `ACTION_VIEW` 保留 `incoming_file.rs` 的单篇 Markdown 管线；`ACTION_SEND` / `ACTION_SEND_MULTIPLE` 在后台逐项检查外部 `content://` 来源并有界复制，拒绝读取 Tau 自身 Provider。iOS 的文件打开及 `tau://share` 由 `incoming_share.rs` 统一接收。分享清单使用批次内相对路径；单篇 md/markdown/mdown/mkd/mkdn 在 UTF-8、≤5 MB 且无额外正文/URL 时交给既有预览，其余作为普通附件处理。`IncomingShareHost` 在资料库 ready 后读取持久清单，位于切库时重挂的插件 Provider 外。当前面板退出或 Markdown 导入页结束并确认批次后才继续消费；冷启动和返回前台都会检查持久清单。Markdown 导入页按分享批次区分实例，避免与既有外部打开入口互相覆盖。

- **解析与落库**：标题取文件名（不含扩展名），忽略 YAML 头。已有版本化 Markdown 解析器返回正文及契约，未知插件的无损载荷保留原版本；查询按文件内容与插件快照区分，加载或解析失败时不能提交。预览使用只读节点文档按契约选择渲染器。卡片、文章和项目复用原创建事务保存正文及契约。外部单文件无法携带相对路径资源，本机相对图片不导入，远程地址原样保留。

## 系统分享收集

外部文字、HTTP(S) 链接、最多 9 张图片或 5 个文件进入「保存到 Tau」面板。链接只离线提取标题与地址，不抓取网页；普通附件超过 50 MB 时保留超限提示，PDF 的书库入口见[电子书与阅读进度](#电子书与阅读进度)，其余合法项可继续保存。附件读取失败与数量截断均有独立提示。去向按内容类型提供卡片、日记、待办和文章，保存后打开对应内容；文章正文与标签使用同一创建事务，日期型待办截止取当地零点。

`incoming_share_take` 领取尚未确认的批次；原生串行处理领取与确认，重复领取会重投同一批次及已提交附件缓存。消费者卸载通过 `incoming_share_release` 使领取标识失效；迟到请求不能重新领取，旧标识不能确认新领取。只有保存成功或用户取消后调用 `incoming_share_acknowledge` 才清理源目录，未确认目录在正常退出后同样保留。取件结果区分批次、已跳过的坏清单和空队列；坏清单不会阻断后续合法内容，传输错误停止消费并等待重试。

`incoming_share_commit_attachment` 按附件合并并发提交并缓存成功地址，失败可重试。附件上传与识图持有批次租约，确认清理等待读取结束后才删除目录。iOS 主应用与扩展共用批次内 `.lease` 文件锁；启动、接收及扩展再次接收时清理超过一小时且无读取租约的目录，排队本身不豁免过期。预览与识图解码前检查像素和内存预算。

iOS Share Extension 源码位于 `src-tauri/ios-share-extension/`，使用 App Group 暂存。iOS 构建入口通过 `scripts/ios-build-support.mjs` 将分享与 WidgetKit 扩展接入生成工程，统一主应用与扩展的版本、共享权限、内嵌依赖及签名预检；正式包使用手动分发签名，数据线安装临时使用自动开发签名。Apple 账号侧的 App Group、描述文件和私钥须预先准备。扩展仅通过 `NSExtensionContext.open` 请求打开 Tau，系统拒绝时保留批次并提示用户在一小时内打开 Tau，主应用在冷启动及回到前台时恢复清单。文档打开关闭原地编辑，由系统交付 `Documents/Inbox` 副本；接收端只从 Inbox 有界复制到私有暂存并清理该副本，不从字符串路径重建 security scope。扩展不通过 responder 链访问 `UIApplication`。

满血版 AI 转交保留全部选中的合法图片；消息被本地会话接纳后才清理内存交接槽，未配置模型或首次发送失败时保留并可重试。

## 桌面小组件与系统快捷入口

系统入口统一使用 `tau://action/*`：`voice` / `capture` 打开极速收集，`todo/new` 打开新建待办，`flashcard` 按当前到期牌组进入复习（无到期卡回闪卡主页），`agenda` 回首页；`agenda?target=cal:N|todo:N` 打开对应详情。`QuickActionHost` 位于资料库 ready 后的稳定宿主，保留尚未导航的动作直到可处理；复用页面通过请求序号重新触发动作，闪卡入口重新读取当前排期。

`WidgetSnapshotSyncHost` 复用首页查询，只在必要域均成功、周期任务依赖就绪且数据属于当前日期和资料库时生成快照。跨日及回前台刷新过期查询，切后台尝试冲刷当前完整快照。发布队列合并等待中的更新，成功回执后才去重；Rust 校验资料库名称与代次，在后台线程串行原子写入小于 4 KiB 的 `widget-snapshot.json`，小组件不打开 SQLite。

Android 的三个 Provider、静态快捷菜单与两个快捷磁贴随 APK 打包；`src-tauri/gen` 中的相关源文件和资源显式进入 Git，JNI 方法由 `proguard-jni.pro` 保留。快照写入 `filesDir` 后刷新 RemoteViews。日期/时区变化、启动广播与跨日闹钟重绘过期状态；闹钟不申请精确调度权限，省电限制可能延迟刷新，周期更新和读取时的日期校验作为补充。锁屏磁贴先解锁再启动动作。

iOS 长按菜单与 URL scheme 随主应用启用。`native-widget/ios` 的静态 Swift 桥接由 Cargo 构建链接，App Group 快照成功写入后请求 WidgetKit 重载 Timeline；系统控制实际刷新时机。尚未配置 App Group 时只写主应用缓存。WidgetKit 扩展源码位于 `ios-widgets-extension/`，Target 随 iOS 构建自动接入，正式归档与导出的 IPA 均校验内嵌扩展及其 App Group。iOS 16 小号极速收集使用整卡语音入口，iOS 17 起提供语音、文字和待办三个入口。Timeline 安排次日过期状态，主应用与扩展都不依赖 AI 模块。接入与验证见 [小组件开发与验证](/docs/guides/dev-mobile-widgets.md)。

## 内容导出、公开分享与系统分享

卡片、文章与项目文档的 `⋯` 菜单收口「分享与导出」面板（`features/contentExport/ShareExportSheet.tsx`），上方为单篇公开网页快照（`PublicShareSection.tsx`，对接 `share.taunote.app`），下方为本地导出四项：复制 Markdown、分享 `.md` 文件、导出长图（overlay 页 `contentImageExport`，真实只读编辑器配合 `@zumer/snapdom` 渲染 2x PNG，自动内联已启用的本机阅读字体 WOFF2 字节）与复制纯文本；长图主题、留白与元素开关存本机 `localStorage`。

- **单篇公开分享**（`src-tauri/src/public_share/`）：复用 `share.taunote.app` 协议（`/api/v1` + `Bearer <deviceId>:<secret>`），设备凭证与资料库空间缓存独立落盘于 `<app_data_dir>/.editor/public-share/`（`device.json` 以 `0600` 权限保存，与同步主库隔离，整库覆盖不丢凭据与授权）；身份对齐主库 `library_identity.source_id` 与 `entity_identities.entity_id`。快照构建器将应用目录内合规本地图片（魔数校验 PNG/JPEG/GIF/WebP/SVG，≤ 2 MB）改写为 `tau-share-resource://<sha256>`，外链原样保留，不可托管本地媒体与未勾选上传的自定义插件块替换为 `tau-share-omitted` 节点；准备发布前持久化 `operationId` 与恢复信息：断网后继续确认已上传完成的提交，未完成的上传释放预占后重新发布；恢复始终绑定原资料库来源与代际。已在其他设备开通空间的资料库通过 6 位配对码（`/api/v1/pairings`）轮询完成授权；已公开内容在详情页元信息行显示可点击的 `已公开 · vN` 徽章，完整版与无 AI 版行为一致。
- **原生本地导出命令**（`src-tauri/src/content_export.rs`）：`export_share_file` 与 `export_save_image` 校验 MIME 白名单（`text/markdown` / `text/plain` / `image/png`）、PNG 文件头、20 MiB 上限与安全文件名，写入 `app_cache_dir()/share-export/<uuid>/`（超过 1 小时自动清理）后交给平台原生桥接。
- **平台桥接**：Android 经 `MainActivity.shareExportFile`（`FileProvider` + `ACTION_SEND`）与 `MainActivity.saveImageToGallery`（API 29+ 写入 `MediaStore.Images` `Pictures/Tau`，更低版本打开系统图片分享面板供用户选择保存，均登记于 `proguard-jni.pro`）；iOS 经 `native-widget/ios/Sources/ShareBridge.swift` 的 `tau_ios_share_file` 弹出 `UIActivityViewController`（含 iPad popover 锚点，存图同样经系统分享面板提供「存储图像」而不静默申请相册写权限）。

## 应用内更新（Android）

「我的 → 关于与更新」（设置模块 `about`，`features/settings/about/`）在 Android 上检查、下载并安装新版本；iOS 只展示应用信息，更新走 App Store / TestFlight。更新说明不在关于页展开，经「更新内容」行进入独立页 `releaseNotes`（`pages/releaseNotes.page.tsx`），有新版本时列出跨越的各版本，已是最新时只列本版。

- **发布源**：`pnpm publish:mobile`（`scripts/publish-mobile.mjs`）把正式 APK 与 `latest.json` 传到 R2 的 `mobile/android/`（`https://dl.taunote.app/mobile/android/`）。清单字段：`version`、`releaseDate`、`file`（固定为 `Tau-v<版本>-android-arm64.apk`）、`size`、`sha256`、`certSha256`、`releaseNotes`（截至该版本的全部说明，来源 `apps/mobile/release-notes/<版本>.md`）。官网下载区读同一份清单。
- **原生命令**（`src-tauri/src/app_update.rs`）：`app_update_check` 读清单并与 `package_info().version` 比较；`app_update_download` 经 `Channel` 回传进度，下载到 `app_cache_dir()/app-update/`，边下边算 SHA-256，大小或摘要不符即删除，同摘要的已下载文件直接复用，同时只允许一个下载；`app_update_install` 只接受版本号、自行拼出缓存路径，经 JNI 调 `MainActivity.installAppUpdate` → `AppUpdateInstaller` 用 FileProvider 交给系统安装器。应用内更新和官网使用固定发布源与清单文件名，将清单的 SHA-256 作为下载地址的查询参数，区分同版本的不同构建。应用前端不传 URL 或路径。
- **安装授权**：清单声明 `REQUEST_INSTALL_PACKAGES`；未获「安装未知应用」授权时打开系统授权页并返回 `permission-required`，用户返回后再点「安装」。覆盖安装要求证书不变，发布脚本以线上清单的 `certSha256` 对账，证书不同拒绝发布。
- **前端状态**：`useAppUpdate`（zustand，模块级）保存检查结果、阶段、进度与 `checkedAt`，离开关于页下载继续。「我的」页的「关于与更新」行（`AboutUpdateItem`）、关于页与更新内容页挂载时调 `useAutoUpdateCheck`：没检查过或距上次成功检查超过 6 小时才发起，检查/下载中或已下载待安装时不打断。有新版本时「关于与更新」行尾显示红点与版本号。错误码 `APP_UPDATE_*` 映射为中文提示。
- **JNI 方法保留**：Rust 经 JNI 按名字调用的 Kotlin 方法（`takeIncomingFile`、`takeIncomingShare`、`installAppUpdate`、`shareExportFile`、`saveImageToGallery` 等）在 Kotlin 侧没有调用方，release 构建的 R8 会删掉，调用时 `NoSuchMethodError` 闪退。这类方法一律登记在 `gen/android/app/proguard-jni.pro`（`git add -f` 入库，build.gradle 收集 app 下所有 `*.pro`）；`publish:mobile` 构建后用 dexdump 对照该文件，缺失即拒绝发布。Rust 侧 JNI 调用失败时清掉待处理的 Java 异常，只让该命令报错。
- **边界**：不做后台静默检查与静默安装；以后进应用商店的渠道包须关闭应用内安装。

## 正文字体

「我的 → 外观 → 正文字体」（overlay 页 `settings-reading-font`，`features/settings/readingFont/` + `components/ReadingFontSection.tsx`）让「内容」换用阅读字体：编辑器正文（含卡片、日记列表预览）、详情页与项目详情的标题区、文章 / 项目卡片的标题与摘要、日记卡片的日期标题；控件、行式列表与元信息保持系统字体。选择存 `setting.json` 的 `appearance.readingFont`（`system | lxgw-wenkai | noto-serif-sc`，缺省 `system`），按设备生效。

- **发布源**：`pnpm publish:fonts`（`scripts/publish-fonts.mjs`，字体源登记在 `scripts/reading-fonts.mjs`）按固定 tag 与摘要下载上游字体与许可，fonttools 无损转 WOFF2，传到 R2 的 `fonts/`（`https://dl.taunote.app/fonts/`）。清单 `manifest.json` 为数组，每项 `id`、`name`、`version`、`license`、`files[]`；`files` 每项 `style`、`weight`（CSS 描述符，可变字体为区间如 `200 900`）、`file`（固定为 `<id>-<version>-<style>.woff2`）、`size`、`sha256`。一款字体可有多个字重文件。
- **原生命令**（`src-tauri/src/reading_font.rs`）：`reading_font_catalog` 读清单；`reading_font_download` 经 `Channel` 回传进度，逐文件下载到 `.editor/fonts/`，边下边算 SHA-256，先写 `.part` 再改名，同摘要文件复用，同时只允许一个下载，`reading_font_cancel_download` 中止；全部文件落盘后写 `<id>.json` 标记，标记有效且文件大小一致才算已安装（`reading_font_installed`）；完成后清理该字体的旧版本文件。`reading_font_read` 按 id + style 返回字节（二进制 IPC）。不提供移除已下载字体的入口。前端不传 URL 或路径。
- **加载**：Android WebView 的 asset 协议加载不稳定，两端统一由 `runtime.ts` 读字节注册 `new FontFace("Tau Reading <id>", buffer, { weight })`，加载完成后才在根上写 `--mobile-reading-font` 与 `--mobile-reading-font-synthesis`（两变量只由该模块写入），`.mobile-card-editor-content`（编辑器正文）与 `.mobile-reading-font`（标题、摘要等不挂编辑器正文类的阅读内容，新增内容卡片按此挂类）消费；加载前、失败或文件缺失时为系统字体。同一字体同一版本只注册一次，换版本时撤下旧字形。
- **粗体**：思源宋体为可变字体，自带全部字重；霞鹜文楷 Screen 只有常规体，选中时开启 `font-synthesis: weight` 合成粗体（根上默认 `none`）。
- **前端状态**：已安装列表与线上清单走 react-query（`queries.ts`）；下载状态在模块级 `useReadingFontDownload`，关闭面板下载继续，完成后自动选中。所选字体未安装时「正文字体」行显示「需重新下载」。
- **授权**：两款字体均为 OFL-1.1，许可文件随字体发布在同目录。霞鹜文楷有保留字体名，作者附加许可允许为网页字体分发转 WOFF2 后沿用原名（不作为可安装桌面字体提供）。

## 语音合成

入口为「我的 → 语音」（设置模块 `voice`），应用设置选择当前账号 / 模型 / 音色并提供试听。插件详情及插件设置页的 `target: "tts"` 由 `MobileProviderSettings` 显示该插件的账号列表与添加入口，再进入 `ttsAccount`、`ttsModels`、`ttsClone` 子页；这些子页按 instanceId 保活。ASR 在语音设置中选用，账号与识别模型由插件页配置，保存不改变当前选用。插件自绘的设置组件在插件详情与插件设置页都由 `PluginSettingsCard` 承载（surface 圆角卡），组件只写内容。插件详情的设置分区与桌面共用 `SettingsDraftController`：组件经 `useSettingsDraft` 报告草稿，`SettingsDraftBar` 贴在滚动区底部安全区之上，返回（经 `PluginPageComponentScope` 的 `guard`，先于插件自己的守卫）、切标签与切分组前由 `SettingsLeaveSheet` 询问。

- **数据**：沿用桌面形状，`ttsProviders[]`（宿主生成的账号实例 ID、插件 ID、名称、插件私有 config、models）与 `ttsUsageSettings.default`。写入只经原生 `plugin_tts_mutate`（`src-tauri/src/tts_settings.rs`），在 `mutate_setting_value` 串行队列内校验窗口、工作区、账号归属与模型去重，成功返回快照后前端才合并；普通全量设置写入由 `preserve_managed_fields` 保留这两个字段。删除当前模型回落到第一个模型并清空音色，没有剩余模型时清空当前选择。设置保存只接受当前插件账号结构，不转换旧内置凭据或同步账本；读取规则见「设置文件」。
- **执行**：每个插件运行时持有一份 `@tau/plugins/tts-host` 的 `RendererTTSRegistry`（与桌面同一核心），`services/plugin-tts.ts` 在同一 WebView 内开会话：open 时冻结账号配置与模型，调用方取消、插件停用或工作区释放都会关闭会话并拒绝迟到结果。网络经插件 fetch 原生桥。
- **账号表单**：账号页由宿主承载显示名称、模型、复刻与删除；凭据字段由插件以 form 声明，宿主用 `MobileProviderForm` 渲染、导航栏「保存」经 `saveTtsConfig` 写回本账号实例（模型取账号已有模型或插件声明的初始目录）。仍以组件注册的旧插件收到 `ttsConfig`；插件不可用时保留配置、不渲染表单。
- **测试与复刻**：测试页可测任意已保存账号，不改写当前服务；合成字节转 Blob 在页内播放，不自动发声，离开页面即取消并释放。文本限 500 字，只约束测试面板。复刻经常驻 file input 选择参考音频，文件大小、格式与上传前置条件由插件校验；本机保存附件时提示需要公网地址的服务商先配置远端上传。
- **边界**：不含编辑器朗读、播客、后台或锁屏播放；凭据与桌面一样保存在应用私有设置文件。

## 文档录音与转写

本机内容详情页通过录音宿主声明文档身份与持久化能力。原生录音停止后按路径存入资源；新插入、重新录制和崩溃找回均通过 `LocalContentDocument.prepareResource` 登记到所属文档的资源映射，启用增量复制的本机文档写入 `tau-resource:` 引用。正文缓存与主库保存成功后才删除录音找回旁注，保存失败保留旁注；找回时已存在同一资源的音频块只重试保存。

入口为插入面板「录音」与音频替换菜单「重新录制」，录音期间胶囊与展开面板共用 `recordingSession` 单例，正文仍可编辑。新插入用顶层块 `pathRef` 跟踪落点，空段之前、非空段之后插入，落点失效时追加文末；重新录制保留自定义标题。离开文档经页面守卫询问完成、放弃或继续。协作文档、速记、闪卡及插件编辑器不声明录音宿主。

原生能力位于 `src-tauri/plugins/native-record` 与 `src-tauri/native-record/{ios,android}`，AAC 单声道 44.1 kHz / 64 kbps 先写 ADTS，停止后重封装 m4a；iOS 使用后台音频模式，Android 使用麦克风前台服务和常驻通知。Rust `recording.rs` 在 `recordings/` 旁注中保存稳定资料库来源、正文身份、开始时间及定位文字；找回先核验来源与正文归属，再按顶层块开头文字定位，找不到则追加文末。旧裸编号、损坏、过期或无法证明归属的录音与旁注原样保留，不按期限自动删除。录音不足 1 秒不入库；前端根据原生电平事件检查 3 小时上限与 50 MB 剩余空间阈值，并在接近上限或开始时不足 200 MB 时提示。录音面板不提供输入设备选择或 iOS 锁屏实时活动。

音频转写先通过所属编辑器的 `IResourceService` 解析文档资源引用，公网地址保持原样。同步资源的 `.bin` 文件通过文件头识别音频格式，避免把可直接交给识别服务的音频误送转码。文字稿按音频节点的稳定身份定位，插入其下一个兄弟位置，支持容器内的嵌套音频。

转写由音频配件栏手动触发，同时只运行一个任务，进度、失败和取消均为运行时状态。识别服务未声明格式或接受原格式时直接交出文件，否则由 symphonia 解码并经 libopus 转为 16 kHz 单声道 Ogg Opus；无可转换格式时提示更换服务。本地资源不为转写上传，远程资源的转码副本仅在当前上传位置为插件存储时上传。最终结果插入新的「文字稿」折叠块，分段时间为纯文本；不跨进程恢复识别任务。识别协议见 [ASR 契约](/packages/asr/README.md)，真机验收步骤见 [录音与转写验收](/docs/guides/dev-mobile-recording.md)。

iOS 录音会话以自有片段起始时间判断录制与暂停状态；系统中断已经暂停原生录制器时，仍结算计时并向界面发送暂停事件，用户手动继续后恢复录制。

## 语音输入

移动宿主保留 ASR 注册表、WebSocket 原生传输、配置存储和 `createMobileSpeechInputService` 编排工厂；壳层不挂载录音 Provider。我的 › 语音 › 语音输入（`settingsModule` 的 `speech-input`）列出系统识别与已启用的识别插件，点已配置的服务即切换，未配置或点箭头进入插件设置页 `pluginSettings`（插件 form 与识别模型）；选用的插件停用后保留选择并提示。插件设置 open 同样打开插件设置页，原生识别接线见[系统语音输入](#系统语音输入)。

业务插件通过 `context.speech` 使用同一识别设置，`app/plugins/speech` 为应用听写与插件录音复用服务实例并互斥占用麦克风。`unavailableReason()` 返回 `null` 表示可用，宿主原样透传；只有语音适配器尚未装配时才返回「插件语音输入尚未就绪」。

Android 清单包含 RECORD_AUDIO/MODIFY_AUDIO_SETTINGS，iOS 包信息包含麦克风用途说明。`plugin_socket` 命令按工作区 token 及窗口作用域校验，系统网络实现使用 tokio-tungstenite；握手失败只保留 HTTP 状态码或 TLS、网络、超时类别，公共连接桥经白名单映射后放入 `error` 事件的 `message`，不传递原始错误、请求头或响应正文。作者契约见 [WebSocket](/plugins/tau-plugin-template/docs/storage-and-network.md#websocket)。采集仅在用户开始语音输入时申请，插件停用和工作区释放取消会话。普通设置快照保留原生管理的 speechInput 数据。

语音输入与键盘平级，代码在 `features/speechInput/`：

- **编辑态入口**：配件栏通用模式左端（「插入」右侧）的输入方式切换键（`AccessoryItemId` 的 `dictation`，白名单可裁剪；上下文、格式模式、只读时不显示）。点击经 `controller.openPanel("voice")` 打开语音面板，与 Aa / ＋ 面板共用键盘等高预留；面板打开时切换键变为 ⌨，点击回到键盘，录音中切回即停止并写入。首次显示时由 `VoiceModeCoach` 提示一次（localStorage 记录）。
- **语音面板期间的焦点**：`openPanel("voice")` 先失焦收起键盘，再给编辑区加 `inputmode="none"` 并重新聚焦，保留系统光标；此时点正文只移动插入点，`handleEditorFocus` 不关语音面板。关闭面板或切到其他面板时移除 `inputmode`，需要弹回键盘时先失焦再聚焦。
- **面板**（`VoicePanel`）：正中大麦克风由 `useHoldGesture` 驱动，按下不足 250ms 为轻点（开始 / 停止并写入），按住超过 250ms 为按住说（松手写入，上滑到 ✕ 松手取消，矩形外扩 24px 判定）。两侧「撤回这段」（撤销上一段写入及其润色）与「换行」（插入点另起一段）。顶部显示计时与波形、上一段结果（已写入字数 / 润色状态）或错误；未配置识别服务、识别出错都显示在面板内，配置类错误给「去设置语音识别」。停止后留在面板，可以连续说多段。
- **编排**（`useVoiceDictation`）：开始时把当前选区（阅读态为文末）锁成 `pointRef`，经 `dictationPreview` 在插入点显示预览，停止后经 `commitDictation` 一次写入、每段一个撤销步；识别文字 7 秒无变化提示「没听到声音」，10 秒无变化自动停止并写入。识别服务实例与可用性判断在 `speechService.ts`。
- **阅读态**（`ReadingVoiceSheet`）：「编辑」悬浮按钮左侧的强调色 🎤 打开底部抽屉版语音面板并立即开始录音，追加到文末（预览另起一段并画出插入点），可连续多段，关闭抽屉不进入编辑。抽屉打开时悬浮按钮隐藏，正文末尾经 `--mobile-editor-toolbar-occlusion` 留白。
- **全局直接说**：首页 Dock 中央 ＋ 轻点展开新建菜单，按住超过 250ms 直接录音（`useVoiceCapture` + `VoiceCaptureCard`），松手把识别原文按行拆段存成一张速记卡片，toast 给「打开」；上滑到 ✕ 取消。新建菜单里的「说一段」打开快速捕获并直接进入语音面板开始录音（`quickCapture` 参数 `voice`，经 `MobileEditorBottomToolbar` 的 `autoStartVoice`），首次点击提示可以长按 ＋。
- **会话**（`useDictationSession`）：包装 `SpeechInputService`，停止、自动停止与服务层 120 秒上限都经 `result` 定稿；连上前停止按取消处理。
- **预览**（`dictationPreview`）：内容 Kit 都装 `host.dictation-preview` 扩展，在锁定插入点放折叠装饰，叶子后接 `contentEditable=false` 的预览文字，不进文档；尾句更浅，取消时变淡划掉。样式与关键帧在 `styles.css` 的 `.dictation-*` / `.voice-*`。
- **AI 润色**：`useVoiceDictation` 缺省按「语音输入整理」的模型分配生成润色器（`services/speechRefinement.ts` 的 `prepareSpeechRefinement`），未分配时不进入润色，调用方也可显式传 `refine`。润色器与风格在录音开始时固定，执行走 `generation.start` 单发（不建会话），提示词与桌面共用 `@tau/asr` 的 `buildSpeechRefinementPrompt`，非 completed 或空正文视为失败。停止先写原文，再经 `refineSpeechInput` 原地替换，面板顶部显示润色中（可跳过）/ 已润色（用原文 / 用润色）/ 失败（重试同一识别结果与润色器）；替换与首次写入合并为一个撤销步，开始下一段时中止上一段未完成的润色。开关与风格在「我的 › 语音输入」的「AI 整理」分组：选了整理模型即开启，「不使用模型」即关闭。

对话输入框的按住说话复用 `useDictationSession`、`useHoldGesture` 与 `speechService`，保留 `DictationOverlay` 及其沉浸区样式；松手发送识别原文，不经 AI 整理。

## 日志与反馈

日志统一落盘在 Rust 侧（`src-tauri/src/logger.rs`）：`<app_data_dir>/.editor/logs/session-<日期>_<时间>-<后缀>.log`，每次启动一个文件，单文件 10MB 轮转为 `*.old.log`，超过 3 天的 session 文件启动时清理。行格式与桌面 electron-log 一致（`[时间] [级别] 消息`），debug 只进开发终端不落盘；确认已有活动数据库后初始化，初始化之前的 Rust 日志先进内存缓冲（上限 256 条）。

前端 console 劫持（`src/utils/console-logger.ts`，main.tsx 首个 import 安装）：保留原输出同时经 `app_log` 命令写入同一文件（带 `[ui]` 来源标记）；单条 4000 字截断、每秒 100 条限流并汇总丢弃数，未捕获异常与 unhandledrejection 一并上报；非 Tauri 环境（浏览器 dev）不安装。关键埋点：插件加载/启用失败（runtime.ts 的 errors.set 处）、插件会话失败与安全模式（PluginProvider）、错误 toast 呈现（AppShell presentError）、同步结果（sync 的 response_ok/response_err 出口）、插件暂存/提交/应用待生效（plugins.rs）与协作服务启动失败、协作会话持久化失败（`features/collaboration/core`）。

番茄钟记录会话操作、阶段到点与实际结算时间，提醒排期记录权限和到点时刻；不记录预设名称、通知标题或正文。通知插件把原生事件暂存于本机偏好，随权限查询、排期结果或前台动作读取携带原始发生时间汇入同一日志；缓存有上限，截断会留痕。Android 记录闹钟接收、前后台分流、通知提交与渠道状态；iOS 记录排期受理、前台展示和通知动作，恢复时观察通知中心仍保留的番茄通知。提交成功仅表示系统调用返回，不保证用户实际看到或听到。

反馈入口在「我的 → 关于与更新 → 反馈」（settingsModule 的 `feedback` 模块，`features/settings/feedback/`），页内分「发送反馈 / 我的反馈」。表单含类型（问题/建议/其他）、正文（≤4000 字）、截图（≤3 张，前端压 WebP/JPEG 长边 1920 后暂存 Rust）、环境信息开关（版本/系统/主题，platform/arch 由 Rust 补齐）、日志开关。文本草稿持久化 localStorage（提交成功后清除），clientRequestId 按草稿签名生成、原样重试复用（服务端幂等）。

提交链路（`src-tauri/src/app_feedback.rs`）：截图经 `app_feedback_image_write` 按 256KB base64 分块暂存内存（Android 字符串 IPC 限制，与 uploadResource 同一模式）；`app_feedback_submit` 先取匿名身份（`.editor/feedback/visitor.json`，`/v1/visitor-session` 传 `client:"mobile"`，与 desktop 同为无 Origin 原生客户端），再 multipart POST `/v1/app-feedback`（`meta` + `image`×N + `log` gzip，日志取本次运行尾部 2MiB + 上次 1MiB）。网络失败返回可重试结果并保留草稿；协议与限额以 `apps/plugin-portal/contracts` 为准。移动端不提供截图标注与性能日志附件。

「我的反馈」列出本机身份提交过的反馈与开发者的回复，点开是 `feedbackThread` 路由页，可在底部追加回复（正文 ≤2000 字，可带截图与日志；开发者请求补充时默认勾上对方请求的日志；回复草稿只属于当前对话，不持久化）。收件箱缓存与合并同样在 `app_feedback.rs`（`.editor/feedback/inbox.json`，合并逻辑有 Rust 单测）：`app_feedback_inbox_sync` 只在存在未结束的反馈、刚提交未出现在列表的反馈或已处理未满 30 天的反馈时请求，节流在 Rust 侧——回到前台需距上次成功拉取 1 小时、打开列表只需 1 分钟；首拉全量把历史回复当作已读起点，本机新提交的反馈首次入箱仍识别开发者回复与状态变化，此后按 `since` 增量（拉满一页立即续拉，失败不推进时钟）。`FeedbackInboxHost`（AppShell 挂载）在启动与回到前台时触发同步，与打开列表共用在途请求、快照回填和通知分发。缓存快照携带独立递增版本，标已读也推进版本；渲染端拒绝迟到的旧快照。未读只记在本机：有未读时「我的」Tab（Dock 与 Rail）和反馈行显示红点，打开对话即标已读（`app_feedback_mark_seen`）。开发者请求补充或告知已处理时发本地通知，通知权限被关闭时只保留红点。

## 正文字数与空文档

移动内容注册表以通用扩展规则加静态插件 editorMetrics 创建统一统计器；编辑、卡片保存、协作投影与日记提交使用同一实例。日记的 wordCount 和待办备注的 descriptionCount 在 TypeScript 命令边界计算，Rust 只校验非负安全整数并存储，不另外提取文本计字符。卡片、文章、项目文档、日程和协作写入边界同样重算，调用方传入的旧 count 不覆盖统一结果。片段复用与空态显示使用独立 isContentEmpty，图片和未知节点不因零字数被视为空白。协议见 [SDK 字数说明](/plugins/tau-plugin-template/docs/editor-export.md#字数统计)。
