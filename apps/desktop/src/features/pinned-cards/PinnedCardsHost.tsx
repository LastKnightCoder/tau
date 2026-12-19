import { useCallback, useEffect, useRef } from "react";
import { usePinnedCardIdList, usePinnedCardsStore } from "@/services/pinned-cards";
import { PinnedCardSlot } from "./PinnedCard";

const SPARK_SVG =
  '<svg viewBox="0 0 12 12" fill="currentColor" aria-hidden="true"><path d="M6 0L7.4 4.6L12 6L7.4 7.4L6 12L4.6 7.4L0 6L4.6 4.6Z"/></svg>';

/**
 * 全局内容浮卡宿主：挂在 AppShell 壳层（z-[70]，高于正文与侧栏，低于命令面板/设置/浮层/弹窗）。
 * 切页保持悬浮，切库与同名库覆盖重连由 AppShell 统一清空；窗口缩放时自动收回越界卡片。
 */
export function PinnedCardsHost() {
  const cardIds = usePinnedCardIdList();
  const clampAllToViewport = usePinnedCardsStore(s => s.clampAllToViewport);
  const sparkLayerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!cardIds.length) return;
    const onResize = () => clampAllToViewport();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [cardIds.length, clampAllToViewport]);

  const spawnSparks = useCallback(
    ({ x, y, width, height }: { x: number; y: number; width: number; height: number }) => {
      const layer = sparkLayerRef.current;
      if (!layer) return;
      const anchors: Array<[number, number]> = [
        [x + 20, y + 14],
        [x + width - 18, y + 12],
        [x + width * 0.45, y - 2],
        [x + width + 2, y + height * 0.35],
        [x - 4, y + height * 0.5],
        [x + width * 0.8, y + height - 8],
        [x + 32, y - 4],
      ];
      anchors.forEach(([ax, ay], i) => {
        const spark = document.createElement("span");
        const size = 7 + (i % 3) * 3;
        spark.style.position = "absolute";
        spark.style.left = `${ax}px`;
        spark.style.top = `${ay}px`;
        spark.style.width = `${size}px`;
        spark.style.height = `${size}px`;
        spark.style.pointerEvents = "none";
        spark.style.color = i % 2 === 0 ? "var(--tau-accent)" : "var(--tau-warn)";
        spark.innerHTML = SPARK_SVG;
        layer.appendChild(spark);

        const angle = (Math.PI * 2 * i) / anchors.length - Math.PI / 2;
        const dist = 18 + (i % 3) * 10;
        const dx = Math.cos(angle) * dist;
        const dy = Math.sin(angle) * dist - 8;

        const animation = spark.animate?.(
          [
            { opacity: 0, transform: "translate(0, 0) scale(0.3) rotate(0deg)" },
            {
              opacity: 0.95,
              transform: `translate(${dx * 0.55}px, ${dy * 0.55}px) scale(1.1) rotate(35deg)`,
              offset: 0.32,
            },
            { opacity: 0, transform: `translate(${dx}px, ${dy}px) scale(0.2) rotate(85deg)` },
          ],
          {
            duration: 540 + i * 35,
            delay: 140,
            easing: "cubic-bezier(0.22, 1, 0.36, 1)",
            fill: "forwards",
          }
        );
        if (animation) {
          animation.onfinish = () => spark.remove();
          animation.oncancel = () => spark.remove();
        } else {
          spark.remove();
        }
      });
    },
    []
  );

  // 星光层常驻且置于浮卡容器之前，确保第一张搜索浮卡 useLayoutEffect 触发时 ref 已就绪
  return (
    <>
      <div
        ref={sparkLayerRef}
        aria-hidden="true"
        className="pointer-events-none fixed inset-0 z-[75] overflow-hidden"
      />
      {cardIds.length > 0 && (
        <div
          data-pinned-cards-layer=""
          className="pointer-events-none fixed inset-0 z-[70] overflow-hidden"
        >
          {cardIds.map(contentId => (
            <PinnedCardSlot key={contentId} contentId={contentId} onSpawnSparks={spawnSparks} />
          ))}
        </div>
      )}
    </>
  );
}
