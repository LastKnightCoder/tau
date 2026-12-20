import { mediaT } from "../i18n";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "motion/react";
import { X } from "lucide-react";
import { useWindowClass } from "../../../router/windowClass";
import { Z_INDEX } from "../../../router/zIndex";
import { useSheetBackDismiss } from "../../../router/useSheetBackDismiss";
import { useScrollLock } from "../../../hooks/useScrollLock";
import BottomSheet from "../../../components/BottomSheet";

interface AdaptiveDrawerSheetProps {
  open: boolean;
  title?: string;
  onClose: () => void;
  dismissible?: boolean;
  /** 自带滚动区的面板可铺满抽屉，省略标题时由面板提供关闭按钮。 */
  fillHeight?: boolean;
  children: ReactNode;
}

/** 手机端用底部 BottomSheet，平板中/宽档用右侧抽屉（对齐设计稿 mode-right）。 */
export function AdaptiveDrawerSheet({
  open,
  title,
  onClose,
  dismissible = true,
  fillHeight = false,
  children,
}: AdaptiveDrawerSheetProps) {
  const windowClass = useWindowClass();
  const isTablet = windowClass !== "compact";

  useSheetBackDismiss(isTablet && open && dismissible, onClose);
  useScrollLock(isTablet && open);

  if (!isTablet) {
    return (
      <BottomSheet
        open={open}
        title={title}
        onClose={onClose}
        dismissible={dismissible}
        fillHeight={fillHeight}
      >
        {children}
      </BottomSheet>
    );
  }

  if (typeof document === "undefined") return null;

  return createPortal(
    <AnimatePresence>
      {open && (
        <div
          className={fillHeight ? "mobile-kb-screen" : "fixed inset-0"}
          style={{ zIndex: Z_INDEX.POPOVER }}
        >
          <motion.div
            key="drawer-mask"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.22 }}
            className="bg-overlay absolute inset-0"
            onClick={() => {
              if (dismissible) onClose();
            }}
          />
          <motion.aside
            key="drawer-panel"
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ type: "spring", stiffness: 380, damping: 36 }}
            className="bg-surface border-line-1 shadow-float absolute top-0 right-0 bottom-0 flex w-[min(390px,86vw)] flex-col border-l"
            style={{
              paddingTop: "var(--mobile-safe-top)",
              paddingBottom: fillHeight
                ? "var(--mobile-screen-safe-bottom)"
                : "var(--mobile-overlay-bottom)",
            }}
          >
            {(!fillHeight || title) && (
              <div className="border-line-1 flex shrink-0 items-center justify-between border-b px-5 py-3.5">
                <h2 className="text-ink-1 text-[16px] font-bold">{title ?? ""}</h2>
                <button
                  type="button"
                  disabled={!dismissible}
                  onClick={onClose}
                  className="text-ink-2 active:bg-press grid h-8 w-8 place-items-center rounded-full disabled:opacity-40"
                  aria-label={mediaT("close")}
                >
                  <X size={18} />
                </button>
              </div>
            )}
            <div
              className={`min-h-0 flex-1 ${
                fillHeight ? "overflow-hidden" : "overflow-y-auto overscroll-contain px-5 py-4"
              }`}
              data-allow-touchmove="true"
            >
              {children}
            </div>
          </motion.aside>
        </div>
      )}
    </AnimatePresence>,
    document.body
  );
}
