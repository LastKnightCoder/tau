/* 白板页缩略示意图渲染器（对应 @tau/whiteboard PageSchematic.tsx）
 * 使用主题 CSS 变量绘制真实画布结构（导图 / 手写笔迹 / PDF 批注 / 框选分栏 / 演示帧 / 架构连线），
 * 随 6 套主题族 × 浅深模式自动适配，不依赖外部图片。
 */
window.WbMockSchematics = (function () {
  function svgWrap(body) {
    return `<svg class="schematic-svg" viewBox="0 0 320 200" preserveAspectRatio="xMidYMid slice" aria-hidden="true">${body}</svg>`;
  }

  const PRESETS = {
    mindmap: () =>
      svgWrap(`
        <path d="M 102 100 C 132 100, 134 52, 166 52" fill="none" stroke="var(--tau-tag-1)" stroke-width="2" opacity="0.72"/>
        <path d="M 102 100 C 134 100, 138 100, 166 100" fill="none" stroke="var(--tau-accent)" stroke-width="2" opacity="0.75"/>
        <path d="M 102 100 C 132 100, 134 148, 166 148" fill="none" stroke="var(--tau-tag-2)" stroke-width="2" opacity="0.72"/>
        <path d="M 224 52 C 242 52, 244 38, 260 38" fill="none" stroke="var(--tau-tag-1)" stroke-width="1.5" opacity="0.58"/>
        <path d="M 224 52 C 242 52, 244 66, 260 66" fill="none" stroke="var(--tau-tag-1)" stroke-width="1.5" opacity="0.58"/>
        <path d="M 224 148 C 242 148, 244 134, 260 134" fill="none" stroke="var(--tau-tag-2)" stroke-width="1.5" opacity="0.58"/>
        <path d="M 224 148 C 242 148, 244 162, 260 162" fill="none" stroke="var(--tau-tag-2)" stroke-width="1.5" opacity="0.58"/>
        <rect x="26" y="82" width="76" height="36" rx="10" fill="var(--tau-accent-soft)" stroke="var(--tau-accent)" stroke-width="1.6"/>
        <rect x="38" y="96" width="52" height="5" rx="2.5" fill="var(--tau-accent-text)" opacity="0.78"/>
        <rect x="166" y="38" width="58" height="28" rx="8" fill="var(--tau-tag-1-soft)" stroke="var(--tau-tag-1)" stroke-width="1.4"/>
        <rect x="176" y="49" width="38" height="4.5" rx="2" fill="var(--tau-tag-1)" opacity="0.75"/>
        <rect x="166" y="86" width="68" height="28" rx="8" fill="var(--tau-bg-surface)" stroke="var(--tau-line-1)" stroke-width="1.4"/>
        <rect x="176" y="97" width="46" height="4.5" rx="2" fill="var(--tau-ink-2)" opacity="0.65"/>
        <rect x="166" y="134" width="58" height="28" rx="8" fill="var(--tau-tag-2-soft)" stroke="var(--tau-tag-2)" stroke-width="1.4"/>
        <rect x="176" y="145" width="36" height="4.5" rx="2" fill="var(--tau-tag-2)" opacity="0.75"/>
        <rect x="260" y="29" width="40" height="18" rx="5" fill="var(--tau-bg-surface)" stroke="var(--tau-line-1)" stroke-width="1.2"/>
        <rect x="260" y="57" width="42" height="18" rx="5" fill="var(--tau-bg-surface)" stroke="var(--tau-line-1)" stroke-width="1.2"/>
        <rect x="260" y="125" width="40" height="18" rx="5" fill="var(--tau-bg-surface)" stroke="var(--tau-line-1)" stroke-width="1.2"/>
        <rect x="260" y="153" width="36" height="18" rx="5" fill="var(--tau-bg-surface)" stroke="var(--tau-line-1)" stroke-width="1.2"/>
      `),

    architecture: () =>
      svgWrap(`
        <rect x="24" y="22" width="124" height="156" rx="10" fill="var(--tau-bg-surface)" fill-opacity="0.76" stroke="var(--tau-line-1)" stroke-width="1.4" stroke-dasharray="4 3"/>
        <rect x="172" y="22" width="124" height="156" rx="10" fill="var(--tau-bg-surface)" fill-opacity="0.76" stroke="var(--tau-line-1)" stroke-width="1.4" stroke-dasharray="4 3"/>
        <rect x="38" y="40" width="96" height="36" rx="8" fill="var(--tau-tag-2-soft)" stroke="var(--tau-tag-2)" stroke-width="1.3"/>
        <rect x="50" y="54" width="58" height="5" rx="2.5" fill="var(--tau-tag-2)" opacity="0.75"/>
        <rect x="38" y="92" width="96" height="36" rx="8" fill="var(--tau-bg-surface)" stroke="var(--tau-line-1)" stroke-width="1.3"/>
        <rect x="50" y="106" width="66" height="4.5" rx="2" fill="var(--tau-ink-2)" opacity="0.6"/>
        <rect x="186" y="48" width="96" height="44" rx="8" fill="var(--tau-accent-soft)" stroke="var(--tau-accent)" stroke-width="1.4"/>
        <rect x="198" y="64" width="56" height="5" rx="2.5" fill="var(--tau-accent-text)" opacity="0.75"/>
        <rect x="198" y="74" width="40" height="4" rx="2" fill="var(--tau-accent-text)" opacity="0.4"/>
        <rect x="186" y="114" width="96" height="44" rx="8" fill="var(--tau-tag-1-soft)" stroke="var(--tau-tag-1)" stroke-width="1.3"/>
        <rect x="198" y="132" width="62" height="4.5" rx="2" fill="var(--tau-tag-1)" opacity="0.7"/>
        <path d="M 134 58 C 154 58, 162 70, 184 70" fill="none" stroke="var(--tau-ink-2)" stroke-width="1.6" opacity="0.7"/>
        <path d="M 134 110 C 156 110, 164 136, 184 136" fill="none" stroke="var(--tau-ink-2)" stroke-width="1.6" opacity="0.7"/>
        <path d="M 234 92 L 234 112" fill="none" stroke="var(--tau-accent)" stroke-width="1.6" opacity="0.7"/>
      `),

    ink: () =>
      svgWrap(`
        <path d="M 38 56 C 58 42, 82 40, 114 54 C 138 64, 168 48, 198 52" fill="none" stroke="var(--tau-ink-1)" stroke-width="2.4" stroke-linecap="round" opacity="0.78"/>
        <path d="M 42 74 C 66 72, 92 78, 128 73" fill="none" stroke="var(--tau-ink-2)" stroke-width="1.7" stroke-linecap="round" opacity="0.6"/>
        <path d="M 52 128 C 68 96, 114 96, 126 128 C 138 158, 92 168, 66 156 C 46 146, 44 138, 52 128 Z" fill="var(--tau-tag-4-soft)" stroke="var(--tau-tag-4)" stroke-width="2" opacity="0.88"/>
        <path d="M 132 132 C 156 130, 174 116, 196 106" fill="none" stroke="var(--tau-accent)" stroke-width="2.2" stroke-linecap="round"/>
        <path d="M 188 103 L 198 106 L 192 115" fill="none" stroke="var(--tau-accent)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>
        <rect x="206" y="76" width="84" height="62" rx="10" fill="var(--tau-bg-surface)" stroke="var(--tau-ink-2)" stroke-width="1.5" opacity="0.92"/>
        <path d="M 220 96 C 236 92, 252 98, 274 94" fill="none" stroke="var(--tau-ink-1)" stroke-width="1.8" stroke-linecap="round" opacity="0.68"/>
        <path d="M 220 112 C 238 110, 254 114, 268 111" fill="none" stroke="var(--tau-tag-2)" stroke-width="2.2" stroke-linecap="round" opacity="0.75"/>
        <path d="M 220 124 C 232 123, 246 125, 260 123" fill="none" stroke="var(--tau-ink-2)" stroke-width="1.5" stroke-linecap="round" opacity="0.55"/>
        <path d="M 164 162 C 194 156, 232 168, 278 158" fill="none" stroke="var(--tau-accent)" stroke-width="4.5" stroke-linecap="round" opacity="0.22"/>
      `),

    pdfInk: () =>
      svgWrap(`
        <rect x="30" y="20" width="112" height="160" rx="7" fill="var(--tau-bg-surface)" stroke="var(--tau-line-1)" stroke-width="1.4"/>
        <rect x="44" y="34" width="66" height="6" rx="2" fill="var(--tau-ink-1)" opacity="0.55"/>
        <rect x="44" y="50" width="84" height="4" rx="2" fill="var(--tau-ink-3)" opacity="0.5"/>
        <rect x="44" y="60" width="76" height="4" rx="2" fill="var(--tau-ink-3)" opacity="0.5"/>
        <rect x="42" y="72" width="86" height="14" rx="3" fill="var(--tau-tag-4-soft)"/>
        <rect x="44" y="77" width="74" height="4" rx="2" fill="var(--tau-tag-4)" opacity="0.75"/>
        <rect x="44" y="96" width="82" height="36" rx="4" fill="var(--tau-tag-2-soft)" opacity="0.75"/>
        <rect x="44" y="142" width="68" height="4" rx="2" fill="var(--tau-ink-3)" opacity="0.5"/>
        <rect x="44" y="152" width="54" height="4" rx="2" fill="var(--tau-ink-3)" opacity="0.5"/>
        <path d="M 130 79 C 154 79, 158 58, 180 58" fill="none" stroke="var(--tau-accent)" stroke-width="1.8" stroke-linecap="round"/>
        <rect x="182" y="36" width="108" height="48" rx="10" fill="var(--tau-accent-soft)" stroke="var(--tau-accent)" stroke-width="1.3"/>
        <rect x="194" y="50" width="70" height="4.5" rx="2" fill="var(--tau-accent-text)" opacity="0.75"/>
        <rect x="194" y="62" width="54" height="4" rx="2" fill="var(--tau-accent-text)" opacity="0.45"/>
        <path d="M 130 116 C 154 116, 158 134, 180 134" fill="none" stroke="var(--tau-tag-1)" stroke-width="1.8" stroke-linecap="round"/>
        <rect x="182" y="108" width="108" height="54" rx="10" fill="var(--tau-bg-surface)" stroke="var(--tau-tag-1)" stroke-width="1.3"/>
        <path d="M 196 128 C 216 122, 240 134, 272 126" fill="none" stroke="var(--tau-tag-1)" stroke-width="2" stroke-linecap="round"/>
        <path d="M 196 144 C 218 142, 238 146, 260 142" fill="none" stroke="var(--tau-ink-2)" stroke-width="1.6" stroke-linecap="round" opacity="0.65"/>
      `),

    columns: () =>
      svgWrap(`
        <rect x="20" y="24" width="84" height="152" rx="10" fill="var(--tau-bg-surface)" stroke="var(--tau-line-1)" stroke-width="1.3"/>
        <rect x="118" y="24" width="84" height="152" rx="10" fill="var(--tau-bg-surface)" stroke="var(--tau-line-1)" stroke-width="1.3"/>
        <rect x="216" y="24" width="84" height="152" rx="10" fill="var(--tau-bg-surface)" stroke="var(--tau-line-1)" stroke-width="1.3"/>
        <rect x="30" y="34" width="42" height="5" rx="2.5" fill="var(--tau-accent-text)" opacity="0.72"/>
        <rect x="128" y="34" width="48" height="5" rx="2.5" fill="var(--tau-tag-2)" opacity="0.72"/>
        <rect x="226" y="34" width="40" height="5" rx="2.5" fill="var(--tau-tag-1)" opacity="0.72"/>
        <rect x="28" y="48" width="68" height="32" rx="7" fill="var(--tau-accent-soft)"/>
        <rect x="28" y="88" width="68" height="36" rx="7" fill="var(--tau-bg-surface-hover)"/>
        <rect x="28" y="132" width="68" height="32" rx="7" fill="var(--tau-bg-surface-hover)"/>
        <rect x="126" y="48" width="68" height="44" rx="7" fill="var(--tau-tag-2-soft)"/>
        <rect x="126" y="100" width="68" height="34" rx="7" fill="var(--tau-bg-surface-hover)"/>
        <rect x="224" y="48" width="68" height="28" rx="7" fill="var(--tau-tag-1-soft)"/>
        <rect x="224" y="84" width="68" height="40" rx="7" fill="var(--tau-tag-1-soft)" opacity="0.65"/>
      `),

    slides: () =>
      svgWrap(`
        <rect x="24" y="26" width="126" height="68" rx="8" fill="var(--tau-bg-surface)" stroke="var(--tau-accent)" stroke-width="1.5"/>
        <rect x="36" y="40" width="60" height="6" rx="2.5" fill="var(--tau-accent-text)" opacity="0.78"/>
        <rect x="36" y="54" width="96" height="4" rx="2" fill="var(--tau-ink-3)" opacity="0.5"/>
        <rect x="36" y="64" width="76" height="4" rx="2" fill="var(--tau-ink-3)" opacity="0.5"/>
        <rect x="170" y="26" width="126" height="68" rx="8" fill="var(--tau-bg-surface)" stroke="var(--tau-line-1)" stroke-width="1.4"/>
        <rect x="184" y="42" width="44" height="36" rx="6" fill="var(--tau-tag-3-soft)"/>
        <rect x="236" y="42" width="46" height="36" rx="6" fill="var(--tau-tag-1-soft)"/>
        <rect x="96" y="110" width="128" height="68" rx="8" fill="var(--tau-bg-surface)" stroke="var(--tau-line-1)" stroke-width="1.4"/>
        <rect x="112" y="126" width="96" height="10" rx="3" fill="var(--tau-tag-4-soft)"/>
        <rect x="112" y="144" width="72" height="4" rx="2" fill="var(--tau-ink-2)" opacity="0.5"/>
        <rect x="112" y="154" width="84" height="4" rx="2" fill="var(--tau-ink-3)" opacity="0.5"/>
        <path d="M 150 60 L 168 60" stroke="var(--tau-accent)" stroke-width="1.6"/>
        <path d="M 232 94 C 232 106, 226 112, 224 126" fill="none" stroke="var(--tau-ink-3)" stroke-width="1.4" stroke-dasharray="3 2"/>
      `),

    collab: () =>
      svgWrap(`
        <rect x="26" y="28" width="114" height="66" rx="10" fill="var(--tau-tag-1-soft)" stroke="var(--tau-tag-1)" stroke-width="1.4"/>
        <rect x="38" y="42" width="64" height="5" rx="2" fill="var(--tau-tag-1)" opacity="0.8"/>
        <rect x="38" y="56" width="86" height="4" rx="2" fill="var(--tau-ink-2)" opacity="0.45"/>
        <rect x="38" y="66" width="68" height="4" rx="2" fill="var(--tau-ink-2)" opacity="0.45"/>
        <rect x="172" y="34" width="120" height="58" rx="10" fill="var(--tau-bg-surface)" stroke="var(--tau-line-1)" stroke-width="1.4"/>
        <rect x="184" y="48" width="76" height="5" rx="2" fill="var(--tau-ink-1)" opacity="0.65"/>
        <rect x="184" y="62" width="90" height="4" rx="2" fill="var(--tau-ink-3)" opacity="0.55"/>
        <rect x="64" y="114" width="194" height="58" rx="10" fill="var(--tau-bg-surface)" stroke="var(--tau-tag-2)" stroke-width="1.4"/>
        <path d="M 80 144 C 110 128, 140 156, 174 138 C 198 126, 222 148, 244 136" fill="none" stroke="var(--tau-tag-2)" stroke-width="2.2" stroke-linecap="round"/>
        <path d="M 140 60 L 170 60" stroke="var(--tau-ink-2)" stroke-width="1.5" opacity="0.65"/>
        <path d="M 88 94 L 116 112" stroke="var(--tau-ink-2)" stroke-width="1.5" opacity="0.65"/>
        <path d="M 228 92 L 204 112" stroke="var(--tau-ink-2)" stroke-width="1.5" opacity="0.65"/>
      `),

    notes: () =>
      svgWrap(`
        <rect x="26" y="28" width="82" height="68" rx="9" fill="var(--tau-tag-4-soft)" stroke="var(--tau-tag-4)" stroke-width="1.3"/>
        <rect x="119" y="28" width="82" height="68" rx="9" fill="var(--tau-tag-5-soft)" stroke="var(--tau-tag-5)" stroke-width="1.3"/>
        <rect x="212" y="28" width="82" height="68" rx="9" fill="var(--tau-tag-3-soft)" stroke="var(--tau-tag-3)" stroke-width="1.3"/>
        <rect x="36" y="42" width="54" height="4.5" rx="2" fill="var(--tau-tag-4)" opacity="0.8"/>
        <rect x="36" y="54" width="60" height="3.5" rx="2" fill="var(--tau-ink-2)" opacity="0.45"/>
        <rect x="129" y="42" width="50" height="4.5" rx="2" fill="var(--tau-tag-5)" opacity="0.8"/>
        <rect x="129" y="54" width="58" height="3.5" rx="2" fill="var(--tau-ink-2)" opacity="0.45"/>
        <rect x="222" y="42" width="56" height="4.5" rx="2" fill="var(--tau-tag-3)" opacity="0.8"/>
        <rect x="222" y="54" width="52" height="3.5" rx="2" fill="var(--tau-ink-2)" opacity="0.45"/>
        <rect x="52" y="114" width="216" height="58" rx="10" fill="var(--tau-bg-surface)" stroke="var(--tau-line-1)" stroke-width="1.3"/>
        <rect x="68" y="130" width="128" height="5" rx="2" fill="var(--tau-ink-1)" opacity="0.6"/>
        <rect x="68" y="144" width="164" height="4" rx="2" fill="var(--tau-ink-3)" opacity="0.5"/>
      `),
  };

  function renderSchematic(preset) {
    const fn = PRESETS[preset];
    return fn ? fn() : "";
  }

  return { renderSchematic };
})();
