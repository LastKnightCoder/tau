# 笔迹数据、增量同步与实时协作

[返回任务入口](README.md) · [交互与模块](design.md) · [验证矩阵](verification.md)

下面先列基线事实，再给待评审的数据结构。示例字段用于对齐各端语义，不能直接当作已注册类型、DDL 或线上协议。

## 从现有事实开始

| 数据     | 当前存储、身份与接入点                                                                                                                                                                                                                                                                                               |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 白板笔迹 | [内置契约](/packages/whiteboard/src/collaboration/builtins.ts) 的 `handwrite` 含 `points / outline / segmented`。文档模式的主体存样式和几何，`host.whiteboard.stroke-segment` 子记录存样本。画布投影组合子记录并生成轮廓，段不单独显示。旧的非分段数据也要保留                                                       |
| 白板文档 | [SQL](/packages/db-schema/schema/main/12_whiteboard_documents.sql) 中 `whiteboard_documents.document_id` 是自然主键。`whiteboard_document_pages` 映射稳定 `page_id` 和本机 `content_id`。`white_board_contents.page_key` 由 documentId 与 pageId 确定，页签次序和本机整数都不能充当跨端身份                          |
| 白板增量 | [声明](/packages/db-schema/schema/main/12_whiteboard_documents.replication.ts) 把 `state / epoch / creation_hash` 放入 `whiteboard-document@2`，`source_id / baseline_id / create_time` 原子竞争，resources 单列解析。revision、revision_hash、contracts、snapshot、页映射和实体关系为投影。当前选中页与缩略图在本机 |
| PDF 原件 | [核心表](/packages/db-schema/schema/main/10_core.sql) 的 `pdfs` 使用本机地址，跨库依赖由复制映射。文件来源经 `resource-source@2` 管理，文件路径和最近阅读页都不能标识一笔                                                                                                                                            |
| PDF 标注 | [写入口](/apps/desktop/src-electron/main/modules/tables/pdf.ts) 用 `annotation_key` 作为逻辑槽位，新建通常生成 UUID。`id` 是本机行号，`annotation.id` 是引擎标注身份，外部来源另存 `nativeSourceKey`。`page_num` 按 `annotation.pageIndex` 零起算，只有展示页码加一                                                  |
| PDF 增量 | [复制声明](/packages/db-schema/schema/main/10_core.replication.ts) 的 `pdf_annotations` 保留到 pdfs 的引用。`pdf_id / page_num / annotation_payload / type / area_data` 原子竞争，notes 和 area_data 分别经 `inline-notes@1`、`area-capture@1` 处理。同一行内追加整页数组不能自动合并并发笔迹                        |

## 拟议的共同语义

```ts
type InkTarget =
  | { kind: "board"; documentId: string; pageId: string }
  | { kind: "pdf"; pdfRef: StablePdfRef; sourceRevision: string; pageIndex: number };

type InkSample = {
  x: number;
  y: number;
  elapsedMs: number;
  pressure?: number;
  tiltX?: number;
  tiltY?: number;
};

type InkStroke = {
  strokeId: string;
  brush: { kind: string; version: number; color: string; opacity: number; width: number };
  samples: InkSample[];
  transform: [number, number, number, number, number, number];
  cuts: Cut[];
};

type InkEdit = {
  operationId: string;
  target: InkTarget;
  observed: StrokeVersion[];
  change: AddStroke | CutStrokes | MoveStrokes | RemoveStrokes;
};
```

- `StablePdfRef` 是可解析并验证来源的 PDF 引用，落 SQL 时经本机映射解析。`sourceRevision` 绑定原件版本，改书名、上次阅读页或笔记不能使笔迹失联。找不到可信原件时保留数据并停止套用。
- 样本在内容局部坐标中记录，时间为相对毫秒，压力归一至 0～1，倾角约定单位与方向后再编解码。缺失和真实零值分开。预测点不入库。单点为可见圆点。`transform` 是二维仿射变换，移动不反复改写样本。校验有限数、长度、顺序、可逆性、版本和解码后大小。
- `Cut` 是一次擦除在原笔局部空间留下的可验证切除区域，带独立身份。整笔删除走删除语义，局部擦除用保留原笔与切除记录的方式试验。命中、导出、重开和选择都以剩余可见区域为准。两笔荧光重叠要保留稳定绘制顺序，不能靠批次到达顺序决定颜色。
- `StrokeVersion` 指向动作实际观察过的笔和版本。`operationId` 用于关联一次操作和重试，分段按笔 ID 和顺序去重，结果未知不换 ID。跨设备去重仍服从所属文档或数据库协议。套索改多笔和连续擦除的一次手势各为一个撤销步骤。复制粘贴生成新身份并重映射引用。
- 持久事实至少能确定原始形状、宽度变化、颜色、顺序、变换及擦除结果。若笔刷版本加输入不足以还原平台笔形，必须补存可移植的宽度或轮廓。仅可从事实准确重建的 SVG、纹理、瓦片和命中索引可丢弃。草稿、未确认输入和仅有的原始样本不得当缓存清理。

## 白板落位与容量选择

先保持 [WhiteboardModel](/packages/collaboration/src/whiteboard-model.ts) 为文档权威。创建、移动、删改、复制走模型命令及受控绑定。旧手写继续按既有契约读取，不在打开时逐笔重写。

M1 对比两种候选。A 用稳定的按笔记录和紧凑样本，测去掉每短笔一个额外分段后的收益。B 将多笔不可变样本打包，仍为每笔保留独立可寻址的变换、删除和擦除事实。验证并发改不同笔、局部撤销、拆包成本、包内寻址和删除后回收。多笔共用一个可覆盖 JSON 字段会造成离线互相覆盖，应淘汰。两种候选都要计算包含历史、墓碑、契约和恢复材料的真实编码体积。

[预算](/packages/collaboration/src/model-limits.ts) 还限制每批 256 条命令、512 KiB、单 patch 64 KiB。大套索必须整手势预检，再考虑分批与一次撤销。无法保证原子性就明确拒绝并保留当前选择。若两案均不足，单列模型扩容和服务端校验成本，不能提前提高限制或把对象挪到模型外逃避计量。

新契约要覆盖画布绑定、投影、命中、剪贴板、缩略图、导出、历史、日志恢复、压缩整理、个人库编解码、房间两端校验。先核对 [复制根白名单](/packages/collaboration/src/replica-whiteboard.ts)，不私加 Y.Doc 根或覆盖已有契约摘要。未知数据按已有保真或拒绝机制处理，禁止降级成空路径后回写。

## PDF 落位与导出

**候选优先试独立笔迹记录。** 一笔一条逻辑事实，按 PDF 和页查询。候选字段有稳定 strokeId、经映射的 pdf_id、原件版本、零基页号、笔型及紧凑路径、顺序、变换。路径与定位在创建后不可分割，变换独立竞争。擦除记录以独立 cutId 引用所属笔，撤销只移除本次切除。删除和撤销均需保留可恢复材料。具体表、字段组、索引和版本待 M1 定案。

另一种候选是沿用 `pdf_annotations` 一笔一行。必须审计 [标注准备](/packages/database-replication/src/main/pdf-annotations.ts)、[阅读器同步](/apps/desktop/src/features/pdfs/reader/useAnnotationSync.ts)、[标注历史](/apps/desktop/src/features/pdfs/reader/annotationHistory.ts)、列表计数、搜索、摘录、闪卡、漫步、白板页边点和 [PDF 导出](/apps/desktop/src/features/pdfs/reader/pdfExport.ts)。若一千笔变成一千条摘录、并发擦除只能覆盖整笔、改一笔需回灌全书或旧端丢字段，就不能直接复用。两个候选只选一个事实源。

PDF 的完整写入单位至少包含所属文件、页、操作涉及的所有笔及切除记录。批量编辑、删除原件、撤销删除和跨库编号重映射后均要检查孤儿与持有。外部 Ink 导入需保留来源身份并去重。选择由引擎或 Tau 的一方绘制，避免双画。导出以确认过的同一修订生成副本，检查原文件字节未变、每笔只出现一次、局部擦除不复活。原件未到齐、版本不符或导出不支持时明确报告，不能静默少笔。

## 接入个人资料库增量同步

1. **来源写入。** 白板沿 [主进程会话](/apps/desktop/src-electron/main/modules/whiteboard-documents/sessions.ts)、[日志](/apps/desktop/src-electron/main/modules/whiteboard-documents/journal.ts) 和主库检查点，保留渲染端 outbox、原租约和退出屏障。PDF 走受管主库短事务。桌面从 `databaseModule.getDatabase` 取得连接，移动 Rust 通过 `capture::transaction` 或 `transaction_with_behavior` 捕获，提交后唤醒。原生画布不另开库。捕获失败整体回滚，保留原操作供重试。
2. **声明和传输。** 主库基线版本 58、复制 `protocolEpoch = 1`，实施前重查。新表在 SQL 与相邻 `.replication.ts` 配对声明自然身份或持久整数分配、引用与 retains、原子组、codec 和列范围。有编辑或撤销的表不标 appendOnly。永久业务触发器登记 triggerRoles 和安装守卫，保留 `same_effects` 审计。超过 1 MiB 的规范逻辑字段走既有分片，超过 16 MiB 的行或快照用公共分页端口。分片不能放宽白板文档预算。
3. **接收安装。** 白板用既有 codec 校验来源、基线、代次和契约，同代同基线沿原模型合并。不同基线或换代遵守已有接纳与保全规则，不逐笔跨基线拼接。[白板投影](/packages/database-replication/src/main/whiteboard-projection.ts) 只使用已安装的稳定页事实。活动文档先保全日志，再向原会话合入，不能以远端快照覆盖尚未投影的本地输入。PDF 按声明解析新本地编号，再按稳定笔和切除身份合并。缺片、坏格式和引用未就绪不推进相应安装水位。
4. **接收后刷新。** 提交后按 `database:replica-committed` 的真实变化表刷新涉及的 PDF 页、白板和查询缓存。索引异步防抖，纯接收不额外生成本机编辑或一次性通知。校验资料库、连接代次与来源版本，换库后丢弃旧回调的显示结果并保留原库未确认材料。
5. **资源与回收。** 默认几何是业务数据。若引入纹理或其他不可重建原件，沿资源准备、清单、`tau-resource:`、引用和 retention-roots 接入，计入活跃值、历史、未确认草稿与在途使用。缺原件的设备可持有已接收笔迹，不能把空白页当作原件重新保存。

## 怎样参与实时协作

| 场景               | 内容与权限                                                                                               | 传输和确认                                                                                        |
| ------------------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 个人白板或个人 PDF | 同一资料库内按各自事实保存                                                                               | 使用已有增量同步，不为每一笔创建房间                                                              |
| 共享白板           | 展开时核实白板身份、房间、角色、epoch 与当前可写状态。只读成员只能浏览，锁定对象不可被橡皮或套索旁路修改 | 走原白板房间。内容操作进入模型，光标与选区沿 Awareness，不能把持久点列塞入在线状态                |
| 共享板中的 PDF     | PDF 原件和个人批注保持原权限。明确放入白板的摘录及板上笔迹属于共享内容                                   | 创建摘录前核对实际发送的文本、截图和来源，不自动夹带私人批注。无权访问者不能从本机同编号 PDF 误跳 |

共享白板延续 [实时收发](/apps/desktop/src-electron/main/modules/whiteboard-documents/realtime.ts) 与 [远端会话](/apps/desktop/src-electron/main/modules/whiteboard-documents/remote.ts)。手势在本机校验和日志落地后可实时发送，`DocumentSyncSession` 的耐久回执负责对账。断线后按向量补缺，未知结果查原回执。被拒祖先连同未确认后继隔离，停止向新房间发送。离开、撤权和换代先保全原分支。个人库接收不能取得房间写权限，房间接收不能派生另一笔个人编辑。

### 必须对齐的并发结果

| 并发操作                                  | 拟议结果与检查点                                                                                             |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 两端离线在同一页分别写 A、B，乱序重复投递 | A、B 各一次，稳定顺序可重建。对账笔迹语义、可见几何和归属，不比较本机整数或修订号                            |
| 同笔局部擦除两处，随后一人撤销            | 保留另一人的切除。采用可独立撤销的切除身份，不能用旧整笔覆盖                                                 |
| 一端移动、一端擦除                        | 在笔迹局部空间应用切除，再应用最终变换。两端同时移动时沿已有几何字段裁决，PDF 的变换作为整体竞争             |
| 删除整笔与追加分段并发                    | 隐藏已删主体，保留合法未归属段。白板沿原恢复区处理，撤销原删除后核对可恢复部分。PDF 不为孤立切除记录另造主体 |
| 套索期间删页、锁定、撤权或换库            | 提交时重查已观察集合和身份。失效则拒绝整次操作，留住未确认材料，不落到相邻页、不改其他设备的新笔             |

这些是验收要求。若现有模型无法表达其中某项，在 M2 明确追加契约或缩小可编辑范围，禁止把未验证的冲突规则标成已支持。

## 兼容、迁移与停写

- **变更前**　清点入口、读取者、导出和删除链，用隔离副本保存旧笔迹、PDF 批注、历史、资源持有、未发送输入和共享分支。记录可读语义与原件摘要。小版本、模型契约、房间协议、主库版本和复制代次分别判断。
- **动库时**　按[变更手册](/docs/guides/db-change-manual.md)更新 SQL、同步声明、双端迁移、校验脚本与 AI Schema。指纹变化提升主库版本，破坏性变更按流程提升 protocolEpoch，不能重写旧基线消除失败。新旧库、重复开库、迁移中断和恢复都要验证。
- **放行前**　固定客户端、服务和插件组合，验证模型接纳与 [白板协作发布检查](/docs/guides/ops-whiteboard-release.md)。旧端不能保真时先限制写入。受控 basic-boards 或单一 codec 跑通不代表完整资料库和线上房间已验收。
- **发现丢笔或错页**　停用受影响的新格式写入口，冻结破坏性整理，保全库、日志、outbox、分支与原件。在副本按最后已确认的身份和修订核对重放，修复后补对账。回退到仍能读取该格式的版本，不能直接用旧端覆盖新数据。
