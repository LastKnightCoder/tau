import { useState, useCallback } from "react";
import {
  Check,
  CopyPlus,
  Pencil,
  Plus,
  X,
  ArrowUp,
  ArrowDown,
  Ellipsis,
  Trash2,
  FolderInput,
} from "lucide-react";
import { mobileContentPlugins } from "../../app/plugins/content";
import type { WhiteboardPageSnapshot } from "@tau/collaboration";
import { DocumentPageSchematic, type createWhiteboardBinding } from "@tau/whiteboard/collaboration";
import BottomSheet from "../../components/BottomSheet";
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
  close,
  save,
  select,
}: Props) {
  const { t } = useMobileI18n();
  const [renaming, setRenaming] = useState<Page>();
  const [expanded, setExpanded] = useState<string>();
  const [removing, setRemoving] = useState<string>();
  const [busy, setBusy] = useState(false);
  function dismiss() {
    setExpanded(undefined);
    setRemoving(undefined);
    setRenaming(undefined);
    close();
  }
  async function change(command: () => string | Promise<string>, keepOpen = false) {
    if (busy) return;
    setBusy(true);
    try {
      binding.flushInputs();
      binding.splitHistory();
      const id = await command();
      binding.splitHistory();
      if (!(await save())) throw new Error("白板未保存");
      if (!binding.model.read().pages.some(p => p.id === id)) throw new Error("页面不可用");
      if (id !== binding.pageId) {
        binding.switchPage(id);
        select(id);
      }
      setRenaming(undefined);
      if (!keepOpen) dismiss();
    } catch {
      toast.error(t("whiteboard.pageError"));
    } finally {
      setBusy(false);
    }
  }
  function reorder(index: number, step: number) {
    const adjacent = pages[index + step];
    if (!adjacent) return;
    void change(() => {
      binding.submit([
        {
          type: "move_page",
          id: pages[index].id,
          ...(step === 1 ? { afterId: adjacent.id } : { beforeId: adjacent.id }),
        },
      ]);
      return current;
    }, true);
  }
  function remove(item: Page, index: number) {
    if (removing !== item.id) {
      setRemoving(item.id);
      return;
    }
    void change(() => {
      const all = binding.model.read().pages;
      const live = all.find(p => p.id === item.id);
      if (!live || all.length < 2) throw new Error("白板至少保留一页");
      const observedElementIds: string[] = [];
      const visit = (rows: typeof live.children) => {
        for (const row of rows) {
          observedElementIds.push(row.id);
          visit(row.children);
        }
      };
      visit(live.children);
      visit(live.recovery);
      binding.submit([{ type: "remove_page", id: item.id, observedElementIds }]);
      return current === item.id ? (all[index + 1] ?? all[index - 1] ?? all[0]).id : current;
    });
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
      setRenaming(undefined);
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
  return (
    <>
      {pages.length > 1 && (
        <nav
          className="board-tabs bg-surface border-line-1 items-center gap-1 overflow-x-auto border-t px-3"
          aria-label={t("whiteboard.pages")}
        >
          {pages.map(item => (
            <button
              key={item.id}
              ref={item.id === current ? reveal : undefined}
              disabled={busy}
              aria-current={current === item.id ? "page" : undefined}
              onClick={() => void change(() => item.id)}
              className="aria-[current=page]:bg-accent-soft aria-[current=page]:text-accent-text h-11 max-w-48 shrink-0 truncate rounded-lg px-4 text-sm"
            >
              {item.title || t("whiteboard.title")}
            </button>
          ))}
          {editable && (
            <button
              aria-label={t("whiteboard.addPage")}
              disabled={busy}
              className="grid size-11 shrink-0 place-items-center"
              onClick={add}
            >
              <Plus size={18} />
            </button>
          )}
        </nav>
      )}
      <BottomSheet open={open} onClose={dismiss} title={title}>
        <div className="overflow-y-auto px-3 pb-4">
          {pages.map((item, i) =>
            renaming?.id === item.id ? (
              <form
                key={item.id}
                className="flex items-center gap-1"
                onSubmit={event => {
                  event.preventDefault();
                  rename(
                    renaming,
                    String(new FormData(event.currentTarget).get("title") ?? "").trim()
                  );
                }}
              >
                <input
                  autoFocus
                  name="title"
                  aria-label={t("whiteboard.pageName")}
                  defaultValue={renaming.title}
                  onFocus={e => e.target.select()}
                  className="bg-page h-11 min-w-0 flex-1 rounded-lg px-3 text-base"
                />
                <button
                  disabled={busy}
                  className="text-accent-text grid size-11 place-items-center"
                  aria-label={t("whiteboard.done")}
                >
                  <Check size={19} />
                </button>
                <button
                  disabled={busy}
                  type="button"
                  className="grid size-11 place-items-center"
                  aria-label={t("common.cancel")}
                  onClick={() => setRenaming(undefined)}
                >
                  <X size={18} />
                </button>
              </form>
            ) : (
              <div key={item.id}>
                <div className="flex items-center">
                  <button
                    type="button"
                    aria-current={current === item.id ? "page" : undefined}
                    disabled={busy}
                    className="active:bg-press aria-[current=page]:text-accent-text flex min-h-12 min-w-0 flex-1 items-center gap-3 rounded-xl px-3"
                    onClick={() => void change(() => item.id)}
                  >
                    <span className="text-ink-3 text-sm tabular-nums">{i + 1}</span>
                    {open && (
                      <span className="border-line-1 bg-page flex h-9 w-14 shrink-0 items-center overflow-hidden rounded border">
                        <DocumentPageSchematic
                          className="size-full"
                          elements={item.children}
                          aspect={14 / 9}
                          definitions={mobileContentPlugins.whiteboardElements}
                          types={binding.options.types}
                          catalog={binding.options.catalog}
                        />
                      </span>
                    )}
                    <span className="flex-1 truncate text-left">
                      {item.title || t("whiteboard.title")}
                    </span>
                    {current === item.id && <Check size={18} />}
                  </button>
                  {editable && (
                    <>
                      <button
                        type="button"
                        className="text-ink-2 grid size-11 place-items-center"
                        aria-label={t("whiteboard.renamePage")}
                        disabled={busy}
                        onClick={() => setRenaming(item)}
                      >
                        <Pencil size={17} />
                      </button>
                      <button
                        type="button"
                        className="text-ink-2 grid size-11 place-items-center"
                        aria-label={t("whiteboard.duplicatePage")}
                        disabled={busy}
                        onClick={() => void change(() => binding.duplicatePage(item.id))}
                      >
                        <CopyPlus size={18} />
                      </button>
                      <button
                        className="text-ink-2 grid size-11 place-items-center"
                        aria-label={t("whiteboard.more")}
                        aria-expanded={expanded === item.id}
                        disabled={busy}
                        onClick={() => {
                          setExpanded(expanded === item.id ? undefined : item.id);
                          setRemoving(undefined);
                        }}
                      >
                        <Ellipsis size={18} />
                      </button>
                    </>
                  )}
                </div>
                {editable && expanded === item.id && (
                  <div className="board-find bg-page flex items-center justify-end gap-2 rounded-xl px-2">
                    <button
                      aria-label={t("whiteboard.up")}
                      onClick={() => reorder(i, -1)}
                      disabled={busy || i === 0}
                    >
                      <ArrowUp size={18} />
                    </button>
                    <button
                      aria-label={t("whiteboard.down")}
                      onClick={() => reorder(i, 1)}
                      disabled={busy || i === pages.length - 1}
                    >
                      <ArrowDown size={18} />
                    </button>
                    {current !== item.id && !!binding.board?.selection.selectedElements.length && (
                      <button
                        aria-label={t("whiteboard.move")}
                        disabled={busy}
                        onClick={() =>
                          void change(() => {
                            const ids =
                              binding.board?.selection.selectedElements.map(e => e.id) ?? [];
                            binding.moveToPage(ids, item.id);
                            return item.id;
                          })
                        }
                      >
                        <FolderInput size={18} />
                      </button>
                    )}
                    <button
                      disabled={busy || pages.length <= 1}
                      aria-label={t(
                        removing === item.id ? "whiteboard.confirmPage" : "whiteboard.remove"
                      )}
                      className="text-danger"
                      style={{ width: "auto", minWidth: 40 }}
                      onClick={() => remove(item, i)}
                    >
                      {removing === item.id ? t("whiteboard.confirmPage") : <Trash2 size={18} />}
                    </button>
                  </div>
                )}
              </div>
            )
          )}
          {editable && (
            <button
              disabled={busy}
              className="text-accent-text flex h-12 w-full items-center gap-2 px-3"
              onClick={add}
            >
              <Plus size={19} />
              {t("whiteboard.addPage")}
            </button>
          )}
        </div>
      </BottomSheet>
    </>
  );
}
