/* 方案说明与交互矩阵抽屉（画板之外按需展开，不占首屏） */
window.TAU_SPEC_PANEL = (() => {
  function renderSpecBody() {
    return `
      <div class="spec-section">
        <h3>核心设计主张：一入口 · 双节奏 · 零盲写</h3>
        <p>
          <strong>核心问题：</strong>从拿起笔，到改完一个错字、挪开两行公式再继续写，视线和手要离开正在写的地方几次？
          Tau 白板同时服务「偶尔圈重点」的桌面知识整理者与「连续演算半小时」的学生：
        </p>
        <p>
          1. <strong>保留原入口、零跳动：</strong>桌面宽屏进入手写时，顶部主工具栏（<code>top: 12px</code>）保持原有位置与骨架，避免轻度用户迷路；下方原有笔设置槽位（<code>top: 58px</code>）升级为<strong>手写笔盒条</strong>，将三支记忆独立样式的笔、双态橡皮、仅选笔迹的套索，以及直达常用色点/粗细收在同一条不透明纸面浮条内。
          <br/>2. <strong>下一次落笔永远可见：</strong>每支笔图标下方直接嵌真实墨色与粗细指示条；橡皮图标与光标直接区分「局部圆径（1:1 实际作用圈）」与「整笔斜杠」；选中已有笔迹时，属性条浮在选区上方并明确标注<strong>「改所选 N 笔」</strong>，与顶部「下一笔设置」彻底解耦。
          <br/>3. <strong>防误触优先于炫技：</strong>手写态下橡皮绝不删题卡/文档卡/图形；套索默认「仅笔迹」穿过卡片边缘也不误拖卡片；iPad 采用顶部单层 44pt 触控笔盒远离下半屏手腕区，并支持左右手避让与选区贴边翻转。
        </p>
      </div>

      <div class="spec-section">
        <h3>高频动线成本核算（点击次数与跨屏往返）</h3>
        <table class="spec-table">
          <thead>
            <tr>
              <th style="width:18%">高频任务</th>
              <th style="width:28%">桌面（鼠标 / 数位笔）</th>
              <th style="width:28%">iPad（Apple Pencil）</th>
              <th style="width:26%">视线 / 手离开书写区</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>换常用色</strong></td>
              <td><strong>1 次点击</strong>（直点笔盒 4 色点，0 次弹窗）；或按 <code>2</code> 直切已记好蓝色的等宽笔（0 次移动鼠标）。</td>
              <td><strong>1 次轻点</strong>顶部笔盒色点（44pt 命中区，无悬停依赖）。</td>
              <td>按键切笔 <strong>0 次</strong>；点色点 <strong>1 次短程上移</strong>，不跨屏往返。</td>
            </tr>
            <tr>
              <td><strong>擦错字再续写</strong></td>
              <td><strong>2 次点击</strong>（点橡皮 <code>E</code> → 局部擦除 → 点左侧笔槽或再按 <code>E</code>/<code>P</code>，保留原色与粗细）。开启「擦完自动回笔」为 <strong>1 次点击</strong>；数位笔尾部橡皮 <strong>0 次点击</strong>。</td>
              <td><strong>2 次轻点</strong>（顶栏橡皮 → 擦除 → 轻点左侧笔槽）；开启「擦完自动回笔」为 <strong>1 次轻点</strong>；Apple Pencil 双击切换为 <strong>0 次离开书写区</strong>。</td>
              <td>常规 <strong>2 次短程往返</strong>（同区位不跨屏）；支持快捷键/笔尾时 <strong>0 次</strong>。</td>
            </tr>
            <tr>
              <td><strong>挪两行再补写</strong></td>
              <td><strong>2 次点击</strong>（套索 <code>L</code> → 圈住两行直接向下拖动 → 点左侧笔槽或按 <code>P</code> 补写）。全程无需切普通指针。</td>
              <td><strong>2 次轻点</strong>（套索 → 圈拖 → 点左侧笔槽）。</td>
              <td>不切普通指针、不误拖题卡，<strong>1～2 次短程往返</strong>。</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="spec-section">
        <h3>核心交互状态对照表</h3>
        <table class="spec-table">
          <thead>
            <tr>
              <th style="width:19%">触发动作</th>
              <th style="width:27%">可见反馈</th>
              <th style="width:27%">下一次落笔行为</th>
              <th style="width:27%">退出或撤销规则</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>点「手写」或按 <code>P</code></td>
              <td>顶部手写图标高亮（陶土橙软底），下方展开不透明笔盒条，上次用的笔槽高亮并显色条。</td>
              <td>立刻用该笔已记住的颜色、粗细与手感连续书写，不打断笔势。</td>
              <td>按 <code>V</code> / 点指针回普通白板；按 <code>Esc</code> 逐级退出（关浮层→清选区→回指针）。</td>
            </tr>
            <tr>
              <td>再次点击已激活的笔槽（或点设置图标）</td>
              <td>正下方展开不透明「笔刷详情」浮层，顶部展示真实起收笔 SVG 预览、12 色板与手感滑杆。</td>
              <td>调色/粗细/手感仅更新该笔槽（只影响接下来的书写），不改画布已有笔迹。</td>
              <td>点击画布任意处、再点笔槽或按 <code>Esc</code> 立即完全收起，且可直接落笔。</td>
            </tr>
            <tr>
              <td>切「橡皮」<code>E</code>（局部 / 整笔）</td>
              <td>图标下字标明「局部」或「整笔」；局部显示 1:1 实际直径虚线圈，整笔显示红色断笔圈并悬停高亮目标笔。</td>
              <td>局部擦除生成真实缺口且切口内不再被命中；整笔擦除松手移除整笔；绝不删题卡、文档或图形。</td>
              <td>一次连续扫擦合并为 <strong>1 步撤销</strong>（<code>⌘Z</code>）；点左侧笔槽、再按 <code>E</code>/<code>P</code> 或开启「擦完自动回笔」即可原样复原上支笔。</td>
            </tr>
            <tr>
              <td>切「手写套索」<code>L</code> 并圈选拖动</td>
              <td>绘制虚线套索轨迹，仅对命中笔迹显示柔和选区框；穿过题卡、文档卡或锁定对象时它们保持静止。</td>
              <td>在选区框内拖动可平移全部所选笔迹；上方（靠近顶部时自动翻至下方）浮出「改所选 N 笔」属性条。</td>
              <td>点空白处取消选区；拖动与批量改色各为 <strong>1 步撤销</strong>；点左侧笔槽或按 <code>P</code> 续写。</td>
            </tr>
            <tr>
              <td>选中多色/含历史纯轮廓旧笔并改属性</td>
              <td>浮条标注「改所选 N 笔」；多色显示多色环与「混合」；含无中心线旧笔时「改宽」置灰并内联说明原因。</td>
              <td>顶部笔盒的「下一笔」墨色与粗细保持原样不变，落笔按顶部笔槽设置出墨。</td>
              <td>批量改色/透明/删除均可 <strong>1 步撤销</strong>；旧笔改色、透明、移动与擦除均照常可用。</td>
            </tr>
            <tr>
              <td>手写中按住 <code>空格</code></td>
              <td>光标临时切换为抓手，拖动平移画布（不影响当前笔槽）。若在指针态选中文档卡，保留原空格速览语义。</td>
              <td>松开空格即刻无缝回到原手写工具继续落笔。</td>
              <td>无需手动切换工具，零模式残留。</td>
            </tr>
            <tr>
              <td>只读态 / 一笔写入受阻</td>
              <td>只读态隐藏编辑工具、顶部显示纸面只读条并拦截落笔；正常自动保存完全静默；仅写入失败时右上出现「重试写入 / 暂存稍后」，保留画布草稿。</td>
              <td>只读态不能落笔；写入受阻时允许重试或继续保留本地未确认草稿，不显示虚假保存成功。</td>
              <td>重试成功后异常提示条静默消失；只读态刷新权限后恢复编辑。</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="spec-section">
        <h3>平板手势、掌触与贴边避让约定</h3>
        <p>
          • <strong>默认触控分工：</strong>Apple Pencil 落笔书写、单指拖拽平移画布、双指捏合缩放（避免手指误画线与误拖卡片）。<br/>
          • <strong>掌触与双触点仲裁：</strong>系统判定掌触时立即撤下该触点预览且不触发卡片拖动或工具点击；当触控笔正在落笔书写期间，忽略后到达的手指触点（不中断当前笔画）；笔尖越过画布边界后返回，前笔在边界处干净收尾，返回后起新笔不拉飞线（同时诚实界定：软件可抑制飞线与误触，但不承诺修复硬件级断触）。<br/>
          • <strong>手腕避让与左右手：</strong>iPad 将主笔盒置于顶部单层远离下半屏手腕压区；切换「左手书写」时撤销/重做移至顶栏右侧、底栏页签向右避让；当选区贴近屏幕顶边（如顶栏下方 112px 内）时，选区浮动属性条自动翻转至选区下方，避免与主笔盒重叠。
        </p>
      </div>

      <div class="spec-section">
        <h3>能力边界、候选设计与工程待验证项</h3>
        <table class="spec-table">
          <thead>
            <tr>
              <th style="width:18%">分类</th>
              <th style="width:82%">条目与边界说明</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><span class="spec-tag ready">已具备能力</span><br/><small>基线 0d7145125</small></td>
              <td>压感笔 / 等宽笔 / 荧光笔几何与渲染；局部切口擦除（<code>Cut</code>）与整笔擦除；仅笔迹套索（点选/圈选/增减选/拖动）；单手势撤销分组；打开白板一次适配旧笔迹（保留原形与分段，纯轮廓旧笔拒绝改宽但允许改色/透明/移动/擦除）；本地恢复草稿与拒写保全机制。</td>
            </tr>
            <tr>
              <td><span class="spec-tag design">产品设计建议</span></td>
              <td>桌面保留原顶栏 + 精简 <code>top: 58px</code> 笔盒条（三笔独立记忆 + 直达色粗 + 图标区分局部/整笔橡皮，不再重复放「回上支笔」按钮，直接点同栏笔槽或按 <code>P</code>/<code>E</code> 返回）；橡皮浮层提供<strong>「擦完一笔自动回笔」</strong>开关；选区四角支持<strong>等比缩放</strong>（复用仿射变换，旧笔同样可缩）；选区属性条收紧为数字角标 + 紧凑控件，旧笔改宽禁用原因按需展开不遮挡下方公式；iPad 44pt 顶栏 + 左右手/贴边避让 + <strong>「允许手指书写」</strong>兜底开关；正常保存静默、仅故障反馈。</td>
            </tr>
            <tr>
              <td><span class="spec-tag candidate">候选 / 待接入能力</span><br/><small>非基线已上线</small></td>
              <td>
                ① <strong>停顿拉直（Hold-to-Snap）</strong>：荧光笔划重点或细笔画分数线/下划线时停顿 ~320ms 自动拉直（本原型已模拟手感，正式引擎待接入）。<br/>
                ② <strong>硬件快捷映射</strong>：Apple Pencil 双击/轻捏默认切换「当前笔 ⇄ 橡皮」；数位笔笔尾翻转或按住 <code>E</code> > 250ms 临时擦除、抬起自动回笔。<br/>
                ③ <strong>自定义笔槽收藏</strong>：后续支持在 3 类笔型外钉选 1~2 支「常用色+粗」快捷笔槽（上限 5 槽），本轮保持 3 槽基线。<br/>
                ④ <strong>专注隐藏栏</strong>：全屏连续书写时经快捷键收起桌面非手写顶栏，默认关闭以保发现性。
              </td>
            </tr>
            <tr>
              <td><span class="spec-tag verify">工程待验证项</span></td>
              <td>组合（Group）内部单笔擦除与套索精细编辑边界；iPadOS 真机实笔/掌触并发与分屏拖拽分隔条后的坐标变换代次刷新；套索超过单批 256 命令 / 512 KiB 模型预算时的预检拒绝与选区保留提示；PDF 卡片展开态与白板层手势严格隔离（同一笔绝不同时落入两处）。</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div class="spec-section">
        <h3>本交互原型的模拟范围声明</h3>
        <p>
          本原型为纯前端离线静态文件（无网络依赖，不修改任何业务代码），用于高保真评审交互与视觉语言：
          数学推导笔迹采用预置 <code>(x, y, pressure)</code> 中心线采样点经轻量 SVG 压感丝带算法生成；
          支持真实自由书写（鼠标/笔速模拟压感）、局部 SVG 掩膜切口擦除、整笔擦除、仅笔迹套索圈选拖动、批量改色/粗细/删除、指针模式移动文档卡与空格速览、以及完整撤销/重做栈。
          真实跨端 Rust/Wasm 笔迹核心、协同 CRDT 增量同步与 iPadOS 原生掌触仲裁以工程基线为准。
        </p>
      </div>
    `;
  }

  return { renderSpecBody };
})();
