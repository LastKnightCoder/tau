import { useEditorI18n } from "../../../i18n";
import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronRight } from "lucide-react";
import { cn, usePortalContainer } from "@tau/ui";
import OverlayBackDismiss from "../OverlayBackDismiss";

import { ContextMenuItem, EditorContextMenuProps } from "./types";
import {
  menuGlassClass,
  menuItemArrowClass,
  menuItemClass,
  menuListClass,
  menuPanelClass,
} from "./menuClasses";

const GAP = 8;
const panelLayoutClass = "flex max-h-[calc(100vh-16px)] flex-col";

interface OpenMenuItem {
  key: string;
  anchor: HTMLElement;
}

function clampToViewport(start: number, size: number, viewport: number) {
  return Math.max(GAP, Math.min(start, viewport - size - GAP));
}

function positionMenus(
  menu: HTMLElement,
  position: EditorContextMenuProps["position"],
  openPath: OpenMenuItem[]
) {
  const { innerWidth, innerHeight } = window;
  menu.style.left = `${clampToViewport(position.x, menu.offsetWidth, innerWidth)}px`;
  menu.style.top = `${clampToViewport(position.y, menu.offsetHeight, innerHeight)}px`;

  // 从外向内定位，子面板的坐标相对父面板，触发行则随列表滚动。
  menu.querySelectorAll<HTMLElement>("[data-submenu]").forEach((panel, level) => {
    const parent = panel.parentElement;
    const anchor = openPath[level]?.anchor;
    if (!parent || !anchor) return;

    const bounds = parent.getBoundingClientRect();
    const right = bounds.right - parent.clientLeft;
    const left = bounds.left + parent.clientLeft - panel.offsetWidth;
    const flip =
      right + panel.offsetWidth > innerWidth - GAP && bounds.left > innerWidth - bounds.right;
    const x = clampToViewport(flip ? left : right, panel.offsetWidth, innerWidth);
    const y = clampToViewport(anchor.getBoundingClientRect().top, panel.offsetHeight, innerHeight);
    panel.style.left = `${x - bounds.left - parent.clientLeft}px`;
    panel.style.top = `${y - bounds.top - parent.clientTop}px`;
  });
}

const EditorContextMenu = memo(
  ({ visible, position, items, onClose, readonly }: EditorContextMenuProps) => {
    const { t } = useEditorI18n();
    const menuRef = useRef<HTMLDivElement>(null);
    const portalContainer = usePortalContainer();
    useEffect(() => {
      if (!visible || readonly) return;
      const previous = document.activeElement;
      menuRef.current?.focus({ preventScroll: true });
      return () => {
        if (previous instanceof HTMLElement && previous.isConnected)
          previous.focus({ preventScroll: true });
      };
    }, [visible, readonly]);
    const [openPath, setOpenPath] = useState<OpenMenuItem[]>([]);

    useLayoutEffect(() => {
      const menu = menuRef.current;
      if (!visible || readonly || !menu) return;

      const updatePosition = () => positionMenus(menu, position, openPath);
      updatePosition();
      window.addEventListener("resize", updatePosition);
      return () => window.removeEventListener("resize", updatePosition);
    }, [visible, readonly, position, items, openPath]);

    // 点击外部关闭
    useEffect(() => {
      if (!visible || readonly) return;

      const handleClickOutside = (e: MouseEvent) => {
        if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
          onClose();
        }
      };

      document.addEventListener("mousedown", handleClickOutside);
      return () => {
        document.removeEventListener("mousedown", handleClickOutside);
      };
    }, [visible, readonly, onClose]);

    useEffect(() => {
      if (!visible || readonly) setOpenPath(prev => (prev.length ? [] : prev));
    }, [visible, readonly]);

    if (!visible || readonly) return null;

    const handleItemSelect = (item: ContextMenuItem, hasChildren: boolean) => {
      if (item.disabled || hasChildren) return;
      item.onSelect?.();
      onClose();
    };

    const closeFrom = (level: number) => {
      setOpenPath(prev => (prev.length > level ? prev.slice(0, level) : prev));
    };

    const renderMenu = (items: ContextMenuItem[], level = 0) => {
      const active = openPath[level];
      const submenu = active && items.find(item => item.key === active.key);

      return (
        <>
          <div
            className={cn(
              "min-h-0 overflow-y-auto overscroll-contain",
              level > 0 && "max-h-[24rem]"
            )}
            onScroll={() => closeFrom(level)}
          >
            <div className={menuListClass}>
              {items.map(item => {
                const hasChildren = Boolean(item.children?.length);
                const isOpen = active?.key === item.key;
                return (
                  <Fragment key={item.key}>
                    {item.separator && (
                      <div className="mx-[12px] my-[5px] h-px bg-[var(--ed-border-soft)]" />
                    )}
                    <div
                      onMouseEnter={event => {
                        if (!hasChildren || level >= 3) {
                          closeFrom(level);
                          return;
                        }
                        const anchor = event.currentTarget;
                        setOpenPath(prev => [...prev.slice(0, level), { key: item.key, anchor }]);
                      }}
                    >
                      <button
                        type="button"
                        className={cn(
                          menuItemClass,
                          isOpen && "bg-[var(--ed-bg-hover)]",
                          item.danger &&
                            "text-[var(--ed-danger)] enabled:hover:bg-[var(--ed-danger-soft)]",
                          item.disabled && "cursor-not-allowed opacity-50"
                        )}
                        role={item.checked !== undefined ? "menuitemcheckbox" : undefined}
                        aria-checked={item.checked}
                        aria-haspopup={hasChildren ? "menu" : undefined}
                        aria-expanded={hasChildren ? isOpen : undefined}
                        onClick={() => handleItemSelect(item, hasChildren)}
                        disabled={item.disabled}
                      >
                        {item.icon && (
                          <span className="flex items-center justify-center text-[16px]">
                            {item.icon}
                          </span>
                        )}
                        <span className="flex-1">{item.label}</span>
                        {item.checked && !hasChildren && (
                          <Check size={14} className="shrink-0 text-[var(--ed-accent)]" />
                        )}
                        {hasChildren && (
                          <span className={menuItemArrowClass}>
                            <ChevronRight size="1em" />
                          </span>
                        )}
                      </button>
                    </div>
                  </Fragment>
                );
              })}
            </div>
          </div>
          {/* 与滚动区同级，避免侧向展开的面板被裁掉。 */}
          {submenu?.children?.length ? (
            <div
              key={submenu.key}
              role="menu"
              data-submenu
              className={cn(
                "absolute top-0 left-0 z-[1] box-border w-max min-w-[160px] max-w-[240px] rounded-[18px] border-[6px] border-solid border-transparent p-[8px]",
                panelLayoutClass,
                menuGlassClass,
                "before:pointer-events-none before:absolute before:-inset-[6px] before:rounded-[inherit] before:border before:border-solid before:border-[var(--ed-border-soft)] before:content-['']"
              )}
            >
              {renderMenu(submenu.children, level + 1)}
            </div>
          ) : null}
        </>
      );
    };

    const stopAll = (event: React.SyntheticEvent) => {
      event.stopPropagation();
      event.preventDefault();
    };

    const stopPropagationOnly = (event: React.SyntheticEvent) => {
      event.stopPropagation();
    };

    return createPortal(
      <div
        ref={menuRef}
        role="menu"
        tabIndex={-1}
        onKeyDown={event => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }}
        className={cn(menuPanelClass, panelLayoutClass)}
        onMouseLeave={() => closeFrom(0)}
        onPointerDown={stopAll}
        onPointerUp={stopAll}
        onClick={stopAll}
        onDoubleClick={stopAll}
        onContextMenu={stopAll}
        onWheel={stopPropagationOnly}
      >
        <OverlayBackDismiss open onDismiss={onClose} />
        {items.length > 0 ? (
          renderMenu(items)
        ) : (
          <div className="p-[12px] text-center text-[13px] text-[var(--ed-text-tertiary)]">
            {t("core.menuEmpty")}
          </div>
        )}
      </div>,
      portalContainer
    );
  }
);

EditorContextMenu.displayName = "EditorContextMenu";

export default EditorContextMenu;
