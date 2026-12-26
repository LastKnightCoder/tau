import { useState, useCallback } from "react";
import {
  ArrowDown,
  ArrowUp,
  Check,
  CopyPlus,
  Ellipsis,
  FolderInput,
  LayoutGrid,
  Pencil,
  Plus,
  Trash2,
  X,
} from "lucide-react";
import { cn } from "@tau/ui";
import { mobileContentPlugins } from "../../app/plugins/content";
import type { WhiteboardPageSnapshot } from "@tau/collaboration";
import { DocumentPageSchematic, type createWhiteboardBinding } from "@tau/whiteboard/collaboration";
import ActionSheet, { type ActionSheetItem } from "../../components/ActionSheet";
import BottomSheet from "../../components/BottomSheet";
import MobileConfirmDialog from "../../components/MobileConfirmDialog";
import { toast } from "../../components/toast";
import { useMobileI18n } from "../../services/i18n-react";

type Page = WhiteboardPageSnapshot;
type Props = {
  binding: ReturnType<typeof createWhiteboardBinding>;
  pages: readonly Page[];
  title: string;
  current: string;
  editable: boolean;
  open: boolean;
  canNavigate(): boolean;
  openManager(): void;
  close(): void;
  save(): Promise<boolean>;
  select(id: string): void;
};

export function BoardPages({
  binding,
  pages,
  title,
  current,
  editable,
  open,
  canNavigate,
  openManager,
  close,
  save,
  select,
}: Props) {
  const { t } = useMobileI18n();
  const [renaming, setRenaming] = useState<Page | null>(null);
  const [menuId, setMenuId] = useState<string | null>(null);
  const menuIndex = pages.findIndex(p => p.id === menuId);
  const menuPage = editable ? pages[menuIndex] : undefined;
  const [deleteTarget, setDeleteTarget] = useState<Page | null>(null);
  const [busy, setBusy] = useState(false);

  const dismiss = useCallback(() => {
    setRenaming(null);
    setMenuId(null);
    setDeleteTarget(null);
    close();
  }, [close]);

  async function change(command: () => string | Promise<string>, keepOpen = false) {
    if (busy || !canNavigate()) return;
    setBusy(true);
    try {
      binding.flushInputs();
      binding.splitHistory();
      const id = await command();
      binding.splitHistory();
      if (!(await save())) throw new Error("白板未保存");
      if (!canNavigate() || !binding.model.read().pages.some(p => p.id === id))
        throw new Error("页面不可用");
      if (id !== binding.pageId) {
        binding.switchPage(id);
        select(id);
      }
      setRenaming(null);
      if (!keepOpen) dismiss();
    } catch {
      toast.error(t("whiteboard.pageError"));
    } finally {
      setBusy(false);
    }
  }

  function reorder(id: string, step: number) {
    void change(() => {
      const live = binding.model.read().pages;
      const index = live.findIndex(p => p.id === id);
      const adjacent = live[index + step];
      if (index < 0 || !adjacent) throw new Error("页面顺序已变化");
      binding.submit([
        {
          type: "move_page",
          id,
          ...(step === 1 ? { afterId: adjacent.id } : { beforeId: adjacent.id }),
        },
      ]);
      return current;
    }, true);
  }

  function confirmRemove(item: Page) {
    setDeleteTarget(null);
    void change(() => {
      const all = binding.model.read().pages;
      const index = all.findIndex(p => p.id === item.id);
      const live = all[index];
      if (!editable || !live || all.length < 2) throw new Error("页面不可用");
      // 确认期间收到的新内容不能并入删除观察集合。
      if (item !== live && JSON.stringify(item) !== JSON.stringify(live))
        throw new Error("页面内容已变化");
      const observedElementIds: string[] = [];
      const visit = (rows: typeof live.children) => {
        for (const row of rows) {
          observedElementIds.push(row.id);
          visit(row.children);
        }
      };
      visit(item.children);
      visit(item.recovery);
      binding.submit([{ type: "remove_page", id: item.id, observedElementIds }]);
      return current === item.id ? (all[index + 1] ?? all[index - 1]).id : current;
    }, true);
  }

  const reveal = useCallback((node: HTMLButtonElement | null) => {
    if (!node?.offsetParent) return;
    node.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, []);

  const add = () =>
    void change(
      () =>
        binding.submit([
          { type: "create_page", title: t("whiteboard.pageIndex", { index: pages.length + 1 }) },
        ]).createdIds[0]
    );

  function rename(item: Page, name: string) {
    if (!name || item.title === name) {
      setRenaming(null);
      return;
    }
    void change(() => {
      const latest = binding.model.read().pages.find(p => p.id === item.id);
      if (!latest || latest.title !== item.title) throw new Error("页名已变化");
      binding.submit([
        {
          type: "edit_page_title",
          id: item.id,
          edit: { offset: 0, remove: item.title.length, text: name },
        },
      ]);
      return current;
    }, true);
  }

  const hasSelection = (binding.board?.selection.selectedElements.length ?? 0) > 0;
  const menuItems: ActionSheetItem[] = menuPage
    ? [
        {
          key: "rename",
          label: t("whiteboard.renamePage"),
          icon: <Pencil size={17} />,
          tone: "sage",
          onClick: () => setRenaming(menuPage),
        },
        {
          key: "dup",
          label: t("whiteboard.duplicatePage"),
          icon: <CopyPlus size={17} />,
          tone: "sky",
          onClick: () => void change(() => binding.duplicatePage(menuPage.id), true),
        },
        ...(menuIndex > 0
          ? [
              {
                key: "up",
                label: t("whiteboard.up"),
                icon: <ArrowUp size={17} />,
                tone: "apricot" as const,
                onClick: () => reorder(menuPage.id, -1),
              },
            ]
          : []),
        ...(menuIndex < pages.length - 1
          ? [
              {
                key: "down",
                label: t("whiteboard.down"),
                icon: <ArrowDown size={17} />,
                tone: "apricot" as const,
                onClick: () => reorder(menuPage.id, 1),
              },
            ]
          : []),
        ...(current !== menuPage.id && hasSelection
          ? [
              {
                key: "move",
                label: t("whiteboard.move"),
                icon: <FolderInput size={17} />,
                tone: "lilac" as const,
                onClick: () =>
                  void change(() => {
                    const ids = binding.board?.selection.selectedElements.map(e => e.id) ?? [];
                    binding.moveToPage(ids, menuPage.id);
                    return menuPage.id;
                  }),
              },
            ]
          : []),
        ...(pages.length > 1
          ? [
              {
                key: "delete",
                label: t("whiteboard.remove"),
                icon: <Trash2 size={17} />,
                danger: true,
                onClick: () => setDeleteTarget(menuPage),
              },
            ]
          : []),
      ]
    : [];

  return (
    <>
      {/* iPad 底部左下悬浮暖纸 SheetBar（仅多页时出现，单页零占位） */}
      {pages.length > 1 && (
        <nav
          className="board-tabs wb-float-pill absolute bottom-[calc(var(--mobile-screen-safe-bottom,0px)+14px)] left-3.5 z-20 max-w-[calc(100%-250px)] items-center gap-1 overflow-x-auto p-1"
          aria-label={t("whiteboard.pages")}
        >
          {pages.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              ref={item.id === current ? reveal : undefined}
              disabled={busy}
              aria-current={current === item.id ? "page" : undefined}
              onClick={() => void change(() => item.id)}
              className={cn(
                "h-8 max-w-[136px] shrink-0 truncate rounded-[9px] px-3 text-[12.5px] transition-colors",
                current === item.id
                  ? "bg-accent-soft text-accent-text font-bold"
                  : "text-ink-2 hover:bg-hover hover:text-ink-1 font-medium"
              )}
            >
              {item.title || t("whiteboard.pageIndex", { index: idx + 1 })}
            </button>
          ))}
          <span className="bg-line-1 mx-0.5 h-5 w-px shrink-0" aria-hidden />
          {editable && (
            <button
              type="button"
              aria-label={t("whiteboard.addPage")}
              disabled={busy}
              className="text-ink-2 hover:bg-hover hover:text-ink-1 grid h-8 w-8 shrink-0 place-items-center rounded-[9px] transition-colors"
              onClick={add}
            >
              <Plus size={16} />
            </button>
          )}
          <button
            type="button"
            aria-label={t("whiteboard.detail.pagesManage")}
            disabled={busy}
            className="text-ink-2 hover:bg-hover hover:text-ink-1 grid h-8 w-8 shrink-0 place-items-center rounded-[9px] transition-colors"
            onClick={openManager}
          >
            <LayoutGrid size={15} />
          </button>
        </nav>
      )}

      {/* 2 列可视化画布缩略图页面管理面板（手机 BottomSheet / iPad 居中卡片） */}
      <BottomSheet open={open} onClose={dismiss} title={title} dismissible={!busy}>
        <div className="space-y-3 pt-1">
          <p className="text-ink-3 text-[12px]">
            {t("whiteboard.detail.pagesCount", { count: pages.length })}
          </p>

          {editable && renaming && (
            <form
              className="border-line-1 bg-surface flex items-center gap-2 rounded-[14px] border p-2"
              onSubmit={event => {
                event.preventDefault();
                rename(
                  renaming,
                  String(new FormData(event.currentTarget).get("title") ?? "").trim()
                );
              }}
            >
              <input
                key={renaming.id}
                autoFocus
                name="title"
                aria-label={t("whiteboard.pageName")}
                defaultValue={renaming.title}
                onFocus={e => e.target.select()}
                className="border-line-1 bg-surface text-ink-1 focus:border-accent h-10 min-w-0 flex-1 rounded-[10px] border px-3 text-[15px] outline-none"
              />
              <button
                type="submit"
                disabled={busy}
                className="bg-accent text-ink-inverse grid h-10 w-10 shrink-0 place-items-center rounded-[10px]"
                aria-label={t("whiteboard.done")}
              >
                <Check size={18} strokeWidth={2.4} />
              </button>
              <button
                type="button"
                disabled={busy}
                className="text-ink-2 hover:bg-hover grid h-10 w-10 shrink-0 place-items-center rounded-[10px]"
                aria-label={t("common.cancel")}
                onClick={() => setRenaming(null)}
              >
                <X size={18} />
              </button>
            </form>
          )}

          <div className="grid grid-cols-2 gap-2.5">
            {pages.map((item, i) => {
              const active = current === item.id;
              return (
                <div
                  key={item.id}
                  className={cn(
                    "bg-surface flex flex-col gap-1.5 rounded-[14px] border p-1.5 transition-colors",
                    active
                      ? "border-accent bg-[color-mix(in_srgb,var(--tau-accent-soft)_28%,var(--tau-bg-surface))]"
                      : "border-line-1"
                  )}
                >
                  <button
                    type="button"
                    aria-current={active ? "page" : undefined}
                    aria-label={item.title || t("whiteboard.pageIndex", { index: i + 1 })}
                    disabled={busy}
                    onClick={() => void change(() => item.id)}
                    className="bg-surface-hover relative aspect-[16/10] w-full overflow-hidden rounded-[9px] bg-[radial-gradient(color-mix(in_srgb,var(--tau-ink-1)_12%,transparent)_1px,transparent_1.1px)] bg-[length:12px_12px] shadow-[inset_0_0_0_1px_var(--tau-line-2)]"
                  >
                    {open && (
                      <DocumentPageSchematic
                        className="absolute inset-0 h-full w-full"
                        elements={item.children}
                        aspect={16 / 10}
                        definitions={mobileContentPlugins.whiteboardElements}
                        types={binding.options.types}
                        catalog={binding.options.catalog}
                      />
                    )}
                  </button>
                  <div className="flex items-center gap-1 px-1">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void change(() => item.id)}
                      className="min-w-0 flex-1 text-left"
                    >
                      <div className="text-ink-1 truncate text-[12.5px] font-bold">
                        {i + 1}. {item.title || t("whiteboard.pageIndex", { index: i + 1 })}
                      </div>
                      <div className="text-ink-3 text-[11px] tabular-nums">
                        {t("whiteboard.list.elementCount", { count: item.children.length })}
                      </div>
                    </button>
                    {editable && (
                      <button
                        type="button"
                        aria-label={t("whiteboard.more")}
                        disabled={busy}
                        onClick={() => setMenuId(item.id)}
                        className="text-ink-3 hover:bg-hover hover:text-ink-1 grid h-7 w-7 shrink-0 place-items-center rounded-[8px]"
                      >
                        <Ellipsis size={15} />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {editable && (
            <button
              type="button"
              disabled={busy}
              onClick={add}
              className="border-line-1 text-accent-text hover:bg-hover flex h-11 w-full items-center justify-center gap-1.5 rounded-[12px] border border-dashed text-[13.5px] font-bold transition-colors"
            >
              <Plus size={17} strokeWidth={2.3} />
              <span>{t("whiteboard.addPage")}</span>
            </button>
          )}
        </div>
      </BottomSheet>

      <ActionSheet
        open={!!menuPage}
        title={menuPage?.title || t("whiteboard.title")}
        items={menuItems}
        onClose={() => setMenuId(null)}
      />

      <MobileConfirmDialog
        open={deleteTarget !== null}
        title={t("whiteboard.confirmPage")}
        description={deleteTarget?.title || t("whiteboard.title")}
        confirmText={t("whiteboard.remove")}
        danger
        loading={busy}
        confirmDisabled={!editable || pages.length < 2}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) confirmRemove(deleteTarget);
        }}
      />
    </>
  );
}
