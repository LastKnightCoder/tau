import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowUpDown,
  Check,
  CheckSquare,
  CloudOff,
  Download,
  ExternalLink,
  Files,
  Hash,
  ImageMinus,
  ImagePlus,
  Loader2,
  PencilLine,
  Tag,
  Trash2,
} from "lucide-react";
import { cn } from "@tau/ui";
import BottomSheet from "../../components/BottomSheet";
import ActionSheet, { type ActionSheetItem } from "../../components/ActionSheet";
import MobileConfirmDialog from "../../components/MobileConfirmDialog";
import { useRouterContext } from "../../router/RouterProvider";
import { useOptionalPageInstanceContext } from "../../router/pageLifecycle";
import { useMobileI18n } from "../../services/i18n-react";
import { PageThumbVisual } from "./WhiteboardCard";
import {
  activePageIndex,
  boardElementCount,
  normalizeBoardTags,
  type WhiteboardSort,
} from "./listModel";
import { getWhiteboardReferences, type BoardEntry } from "./session";

const PAPER_INPUT_CLASS =
  "border-line-1 bg-surface text-ink-1 placeholder:text-ink-3 focus:border-accent min-h-[42px] w-full rounded-[12px] border px-3 py-2 text-[15px] outline-none transition-[border-color,box-shadow] focus:shadow-[var(--tau-focus-ring)]";

export function WhiteboardInfoSheet({
  open,
  mode,
  initial,
  presetTag,
  knownTags,
  busy,
  onClose,
  onSubmit,
}: {
  open: boolean;
  mode: "create" | "edit";
  initial?: BoardEntry | null;
  presetTag?: string;
  knownTags: string[];
  busy: boolean;
  onClose: () => void;
  onSubmit: (info: { title: string; description: string; tags: string[] }) => Promise<void>;
}) {
  const { t } = useMobileI18n();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const [tagDraft, setTagDraft] = useState("");

  useEffect(() => {
    if (!open) return;
    if (mode === "edit" && initial) {
      setTitle(initial.title);
      setDescription(initial.description);
      setTags([...initial.tags]);
    } else {
      setTitle("");
      setDescription("");
      setTags(presetTag ? [presetTag] : []);
    }
    setTagDraft("");
  }, [open, mode, initial, presetTag]);

  const allTags = normalizeBoardTags([...knownTags, ...tags]);
  const toggleTag = (tag: string) => {
    setTags(prev => (prev.includes(tag) ? prev.filter(item => item !== tag) : [...prev, tag]));
  };
  const commitDraftTag = () => {
    const clean = tagDraft.trim();
    if (!clean) return;
    setTags(prev => normalizeBoardTags([...prev, clean]));
    setTagDraft("");
  };

  return (
    <BottomSheet
      open={open}
      title={t(mode === "edit" ? "whiteboard.list.editTitle" : "whiteboard.new")}
      onClose={onClose}
    >
      <form
        className="mt-2 flex flex-col gap-3.5"
        onSubmit={e => {
          e.preventDefault();
          const finalTags = tagDraft.trim() ? normalizeBoardTags([...tags, tagDraft]) : tags;
          void onSubmit({ title, description, tags: finalTags });
        }}
      >
        <label className="flex flex-col gap-1.5">
          <span className="text-ink-2 text-[12.5px] font-semibold">{t("whiteboard.name")}</span>
          <input
            autoFocus={mode === "create"}
            maxLength={120}
            value={title}
            onChange={e => setTitle(e.target.value)}
            placeholder={t("whiteboard.title")}
            className={PAPER_INPUT_CLASS}
          />
        </label>

        <label className="flex flex-col gap-1.5">
          <span className="text-ink-2 text-[12.5px] font-semibold">
            {t("whiteboard.list.description")}
          </span>
          <input
            maxLength={160}
            value={description}
            onChange={e => setDescription(e.target.value)}
            placeholder={t("whiteboard.list.descriptionPlaceholder")}
            className={PAPER_INPUT_CLASS}
          />
        </label>

        <div className="flex flex-col gap-2">
          <span className="text-ink-2 text-[12.5px] font-semibold">
            {t("whiteboard.list.tags")}
          </span>
          {allTags.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {allTags.map(tag => {
                const active = tags.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => toggleTag(tag)}
                    className={cn(
                      "inline-flex h-[30px] items-center gap-1 rounded-full border px-2.5 text-[12.5px] transition-colors",
                      active
                        ? "bg-accent-soft text-accent-text border-[color-mix(in_srgb,var(--tau-accent)_34%,transparent)] font-bold"
                        : "border-line-1 bg-surface text-ink-2 hover:bg-hover font-medium"
                    )}
                  >
                    {active ? <Check size={12} strokeWidth={2.5} /> : <Hash size={11} />}
                    <span>{tag}</span>
                  </button>
                );
              })}
            </div>
          )}
          <div className="flex items-center gap-2">
            <input
              value={tagDraft}
              maxLength={40}
              onChange={e => setTagDraft(e.target.value)}
              onKeyDown={e => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && tagDraft.trim()) {
                  e.preventDefault();
                  commitDraftTag();
                }
              }}
              placeholder={t("whiteboard.list.addTagPlaceholder")}
              className={cn(PAPER_INPUT_CLASS, "min-h-[38px] text-[14px]")}
            />
            <button
              type="button"
              disabled={!tagDraft.trim()}
              onClick={commitDraftTag}
              className="border-line-1 bg-surface text-ink-1 hover:bg-hover h-[38px] shrink-0 rounded-[11px] border px-3 text-[13px] font-semibold disabled:opacity-40"
            >
              {t("whiteboard.list.addTag")}
            </button>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={onClose}
            className="border-line-1 bg-surface text-ink-1 hover:bg-hover h-10 rounded-[12px] border px-4 text-[13.5px] font-semibold"
          >
            {t("common.cancel")}
          </button>
          <button
            type="submit"
            disabled={busy}
            className="shadow-lift text-ink-inverse bg-accent hover:bg-accent-hover inline-flex h-10 items-center gap-1.5 rounded-[12px] px-4 text-[13.5px] font-bold disabled:opacity-55"
          >
            {busy && <Loader2 size={15} className="animate-spin" />}
            <span>
              {t(mode === "edit" ? "whiteboard.list.editSubmit" : "whiteboard.list.createSubmit")}
            </span>
          </button>
        </div>
      </form>
    </BottomSheet>
  );
}

export function WhiteboardActionSheet({
  board,
  onClose,
  onOpen,
  onPickPages,
  onEdit,
  onPickCover,
  onRemoveCover,
  onStartBatch,
  onDelete,
}: {
  board: BoardEntry | null;
  onClose: () => void;
  onOpen: (board: BoardEntry) => void;
  onPickPages: (board: BoardEntry) => void;
  onEdit: (board: BoardEntry) => void;
  onPickCover: (board: BoardEntry) => void;
  onRemoveCover: (board: BoardEntry) => void;
  onStartBatch: (board: BoardEntry) => void;
  onDelete: (board: BoardEntry) => void;
}) {
  const { t } = useMobileI18n();
  if (!board) return <ActionSheet open={false} onClose={onClose} items={[]} />;

  const isLegacy = board.documentId === null;
  const multi = board.pages.length > 1;
  const currentIdx = activePageIndex(board);
  const currentPage = board.pages[currentIdx];

  const primaryGroup: ActionSheetItem[] = isLegacy
    ? [
        {
          key: "legacy",
          label: t("whiteboard.list.legacyShort"),
          desc: t("whiteboard.list.legacyHint"),
          disabled: true,
          onClick: onClose,
        },
      ]
    : [
        {
          key: "open",
          label: t("whiteboard.open"),
          icon: <ExternalLink size={17} />,
          tone: "apricot",
          trailing: currentPage?.name || t("whiteboard.pageIndex", { index: currentIdx + 1 }),
          onClick: () => onOpen(board),
        },
        ...(multi
          ? [
              {
                key: "pages",
                label: t("whiteboard.list.pickPage"),
                icon: <Files size={17} />,
                tone: "sky" as const,
                trailing: t("whiteboard.list.pageCount", { count: board.pages.length }),
                onClick: () => onPickPages(board),
              },
            ]
          : []),
      ];

  const manageGroup: ActionSheetItem[] = isLegacy
    ? []
    : [
        {
          key: "edit",
          label: t("whiteboard.list.editInfo"),
          icon: <PencilLine size={17} />,
          tone: "sage",
          onClick: () => onEdit(board),
        },
        {
          key: "cover",
          label: t(board.snapshot ? "whiteboard.list.replaceCover" : "whiteboard.list.setCover"),
          icon: <ImagePlus size={17} />,
          tone: "lilac",
          onClick: () => onPickCover(board),
        },
        ...(board.snapshot
          ? [
              {
                key: "remove-cover",
                label: t("whiteboard.list.removeCover"),
                icon: <ImageMinus size={17} />,
                tone: "butter" as const,
                onClick: () => onRemoveCover(board),
              },
            ]
          : []),
        {
          key: "batch",
          label: t("whiteboard.list.batchSelect"),
          icon: <CheckSquare size={17} />,
          tone: "sky",
          onClick: () => onStartBatch(board),
        },
      ];

  const dangerGroup: ActionSheetItem[] = [
    {
      key: "delete",
      label: t("whiteboard.list.deleteTitle"),
      icon: <Trash2 size={17} />,
      danger: true,
      onClick: () => onDelete(board),
    },
  ];

  const groups = [primaryGroup, manageGroup, dangerGroup].filter(g => g.length > 0);
  const subtitle = `${t("whiteboard.list.pageCount", { count: board.pages.length })} · ${t("whiteboard.list.elementCount", { count: boardElementCount(board) })}`;

  return (
    <ActionSheet
      open
      title={board.title.trim() || t("whiteboard.title")}
      kind={t("feature.whiteboards")}
      subtitle={subtitle}
      groups={groups}
      onClose={onClose}
    />
  );
}

export function WhiteboardPagesSheet({
  board,
  onClose,
  onOpenPage,
}: {
  board: BoardEntry | null;
  onClose: () => void;
  onOpenPage: (board: BoardEntry, pageIndex: number) => void;
}) {
  const { t } = useMobileI18n();
  const currentIdx = board ? activePageIndex(board) : 0;

  return (
    <BottomSheet
      open={board !== null}
      title={board ? board.title.trim() || t("whiteboard.title") : ""}
      onClose={onClose}
    >
      {board && (
        <div className="space-y-3 pt-1">
          <p className="text-ink-3 text-[12.5px]">
            {t("whiteboard.list.pickPageHint", { count: board.pages.length })}
          </p>
          <div className="grid grid-cols-2 gap-2.5">
            {board.pages.map((page, idx) => (
              <button
                key={page.contentId}
                type="button"
                onClick={() => {
                  onClose();
                  onOpenPage(board, idx);
                }}
                className={cn(
                  "bg-surface flex flex-col gap-1.5 rounded-[14px] border p-1.5 text-left transition-colors",
                  idx === currentIdx
                    ? "border-accent bg-[color-mix(in_srgb,var(--tau-accent-soft)_32%,var(--tau-bg-surface))]"
                    : "border-line-1 hover:bg-hover"
                )}
              >
                <div className="bg-surface-hover relative aspect-[16/10] w-full overflow-hidden rounded-[9px] bg-[radial-gradient(color-mix(in_srgb,var(--tau-ink-1)_12%,transparent)_1px,transparent_1.1px)] bg-[length:12px_12px] shadow-[inset_0_0_0_1px_var(--tau-line-2)]">
                  <PageThumbVisual page={page} compact />
                </div>
                <div className="flex items-center justify-between gap-1 px-1">
                  <span className="text-ink-1 truncate text-[12.5px] font-semibold">
                    {idx + 1}. {page.name || t("whiteboard.pageIndex", { index: idx + 1 })}
                  </span>
                  <span className="text-ink-3 shrink-0 text-[11px] tabular-nums">
                    {page.elementCount}
                  </span>
                </div>
              </button>
            ))}
          </div>
        </div>
      )}
    </BottomSheet>
  );
}

export function WhiteboardDeleteDialog({
  targets,
  busy,
  onCancel,
  onConfirm,
}: {
  targets: BoardEntry[];
  busy: boolean;
  onCancel: () => void;
  onConfirm: (references: Map<BoardEntry, string[]>) => void;
}) {
  const { t } = useMobileI18n();
  const open = targets.length > 0;
  const single = targets.length === 1 ? targets[0] : null;
  const [result, setResult] = useState<{
    targets: BoardEntry[];
    links?: Map<BoardEntry, string[]>;
  }>();
  const checked = result?.targets === targets ? result : undefined;
  const links = checked?.links;
  const refs = [...new Set(links ? [...links.values()].flat() : [])];
  useEffect(() => {
    if (!targets.length) {
      setResult(undefined);
      return;
    }
    let alive = true;
    async function inspect() {
      const links = new Map<BoardEntry, string[]>();
      for (const board of targets) {
        if (!alive) return;
        links.set(board, await getWhiteboardReferences(board));
      }
      if (alive) setResult({ targets, links });
    }
    void inspect().catch(() => {
      if (alive) setResult({ targets });
    });
    return () => {
      alive = false;
    };
  }, [targets]);

  const title = single
    ? t("whiteboard.list.deleteTitle")
    : t("whiteboard.list.deleteBatchTitle", { count: targets.length });

  const description = (
    <div className="max-h-[50dvh] space-y-2.5 overflow-y-auto text-left">
      {single && (
        <p className="font-semibold break-words">{single.title || t("whiteboard.title")}</p>
      )}
      <p>
        {single
          ? t("whiteboard.list.deleteDesc", {
              pages: single.pages.length,
              elements: boardElementCount(single),
            })
          : t("whiteboard.list.deleteBatchDesc")}
      </p>
      {checked && !links ? (
        <p role="alert" className="text-danger">
          {t("whiteboard.list.checkFailed")}
        </p>
      ) : !checked ? (
        <p className="text-ink-3 text-[12px]">{t("whiteboard.list.deleteChecking")}</p>
      ) : refs.length > 0 ? (
        <div className="bg-warn-soft rounded-[11px] px-3 py-2.5 text-[12.5px]">
          <p className="text-warn font-semibold">
            {t("whiteboard.list.deleteRefs", { count: refs.length })}
          </p>
          <ul className="text-ink-1 mt-1 list-disc space-y-0.5 pl-4">
            {refs.map(name => (
              <li key={name} className="truncate">
                {name}
              </li>
            ))}
          </ul>
          <p className="text-ink-2 mt-1.5">{t("whiteboard.list.deleteUnlink")}</p>
        </div>
      ) : null}
    </div>
  );

  return (
    <MobileConfirmDialog
      open={open}
      title={title}
      description={description}
      confirmText={t("whiteboard.list.deleteConfirm")}
      danger
      loading={busy}
      onCancel={onCancel}
      confirmDisabled={!links}
      onConfirm={() => {
        if (links) onConfirm(links);
      }}
    />
  );
}

export function WhiteboardSortSheet({
  open,
  sort,
  onClose,
  onSelect,
}: {
  open: boolean;
  sort: WhiteboardSort;
  onClose: () => void;
  onSelect: (next: WhiteboardSort) => void;
}) {
  const { t } = useMobileI18n();
  const options: { id: WhiteboardSort; label: string; desc: string }[] = [
    {
      id: "updated",
      label: t("whiteboard.list.sortUpdated"),
      desc: t("whiteboard.list.sortUpdatedDesc"),
    },
    {
      id: "created",
      label: t("whiteboard.list.sortCreated"),
      desc: t("whiteboard.list.sortCreatedDesc"),
    },
    {
      id: "title",
      label: t("whiteboard.list.sortName"),
      desc: t("whiteboard.list.sortNameDesc"),
    },
  ];

  return (
    <ActionSheet
      open={open}
      title={t("whiteboard.list.sortTitle")}
      items={options.map(opt => ({
        key: opt.id,
        label: opt.label,
        desc: opt.desc,
        selected: sort === opt.id,
        onClick: () => onSelect(opt.id),
      }))}
      onClose={onClose}
    />
  );
}

export function WhiteboardHeaderMenuSheet({
  open,
  sort,
  offlineDraftCount,
  onClose,
  onStartBatch,
  onOpenSort,
  onOpenRecovery,
}: {
  open: boolean;
  sort: WhiteboardSort;
  offlineDraftCount: number;
  onClose: () => void;
  onStartBatch: () => void;
  onOpenSort: () => void;
  onOpenRecovery: () => void;
}) {
  const { t } = useMobileI18n();
  const sortText =
    sort === "created"
      ? t("whiteboard.list.sortCreated")
      : sort === "title"
        ? t("whiteboard.list.sortName")
        : t("whiteboard.list.sortUpdated");

  const items: ActionSheetItem[] = [
    {
      key: "batch",
      label: t("whiteboard.list.batchManage"),
      icon: <CheckSquare size={17} />,
      tone: "apricot",
      onClick: onStartBatch,
    },
    {
      key: "sort",
      label: t("whiteboard.list.sortTitle"),
      icon: <ArrowUpDown size={17} />,
      tone: "sky",
      trailing: sortText,
      onClick: onOpenSort,
    },
    ...(offlineDraftCount > 0
      ? [
          {
            key: "recovery",
            label: t("whiteboard.offlineDrafts"),
            icon: <CloudOff size={17} />,
            tone: "butter" as const,
            trailing: `${offlineDraftCount}`,
            onClick: onOpenRecovery,
          },
        ]
      : []),
  ];

  return (
    <ActionSheet open={open} title={t("feature.whiteboards")} items={items} onClose={onClose} />
  );
}

export function WhiteboardBatchTagSheet({
  open,
  count,
  knownTags,
  busy,
  onClose,
  onApply,
}: {
  open: boolean;
  count: number;
  knownTags: string[];
  busy: boolean;
  onClose: () => void;
  onApply: (tag: string) => void;
}) {
  const { t } = useMobileI18n();
  const [draft, setDraft] = useState("");
  useEffect(() => {
    if (open) setDraft("");
  }, [open]);

  return (
    <BottomSheet
      open={open}
      title={t("whiteboard.list.batchTagTitle", { count })}
      onClose={onClose}
    >
      <div className="space-y-3 pt-1">
        {knownTags.length > 0 && (
          <div className="flex flex-wrap gap-2">
            {knownTags.map(tag => (
              <button
                key={tag}
                type="button"
                disabled={busy}
                onClick={() => onApply(tag)}
                className="border-line-1 bg-surface text-ink-1 hover:bg-hover inline-flex h-[34px] items-center gap-1.5 rounded-full border px-3 text-[13px] font-semibold disabled:opacity-45"
              >
                <Tag size={13} />
                <span>{tag}</span>
              </button>
            ))}
          </div>
        )}
        <form
          className="flex items-center gap-2"
          onSubmit={e => {
            e.preventDefault();
            const clean = draft.trim();
            if (clean) onApply(clean);
          }}
        >
          <input
            value={draft}
            maxLength={40}
            onChange={e => setDraft(e.target.value)}
            placeholder={t("whiteboard.list.addTagPlaceholder")}
            className={cn(PAPER_INPUT_CLASS, "min-h-[40px] text-[14px]")}
          />
          <button
            type="submit"
            disabled={busy || !draft.trim()}
            className="bg-accent text-ink-inverse h-10 shrink-0 rounded-[11px] px-4 text-[13px] font-bold disabled:opacity-45"
          >
            {t("whiteboard.list.addTag")}
          </button>
        </form>
      </div>
    </BottomSheet>
  );
}

/** 底部悬浮暖纸批量操作条（对齐 BatchActionBar.tsx：手机通栏圆角条，平板居中 320px 浮岛） */
export function WhiteboardBatchDock({
  open,
  selectedCount,
  busy,
  onTag,
  onExport,
  onDelete,
}: {
  open: boolean;
  selectedCount: number;
  busy: boolean;
  onTag: () => void;
  onExport: () => void;
  onDelete: () => void;
}) {
  const { t } = useMobileI18n();
  const pageCtx = useOptionalPageInstanceContext();
  const { state } = useRouterContext();
  if (!open || typeof document === "undefined") return null;
  if (pageCtx && pageCtx.phase !== "active") return null;
  const overlay = state.overlays.entries.at(-1);
  if (overlay && overlay.createdAt > (state.screens.entries.at(-1)?.createdAt ?? 0)) return null;
  const disabled = selectedCount === 0 || busy;

  return createPortal(
    <div
      data-page-footer
      data-no-tab-swipe
      className="pointer-events-none fixed inset-x-0 bottom-0 flex items-end justify-center px-3.5 pt-4 pb-[calc(12px+var(--mobile-safe-bottom))]"
      style={{
        zIndex: 46,
        left: "var(--screen-inset-left, 0px)",
        background:
          "linear-gradient(to top, var(--tau-bg-surface) 58%, color-mix(in srgb, var(--tau-bg-surface) 76%, transparent) 82%, transparent)",
      }}
    >
      <div className="bg-surface border-line-1 shadow-float medium:max-w-[320px] pointer-events-auto grid h-[58px] w-full max-w-[344px] grid-cols-3 items-center rounded-[20px] border px-1.5">
        <button
          type="button"
          disabled={disabled}
          onClick={onTag}
          className="text-ink-1 active:bg-hover flex h-[46px] flex-col items-center justify-center gap-0.5 rounded-[13px] text-[11px] font-bold transition-colors disabled:opacity-40"
        >
          <Tag size={18} strokeWidth={2} aria-hidden />
          <span>{t("whiteboard.list.batchTag")}</span>
        </button>

        <button
          type="button"
          disabled={disabled}
          onClick={onExport}
          className="text-ink-1 active:bg-hover flex h-[46px] flex-col items-center justify-center gap-0.5 rounded-[13px] text-[11px] font-bold transition-colors disabled:opacity-40"
        >
          {busy ? (
            <Loader2 size={18} className="animate-spin" aria-hidden />
          ) : (
            <Download size={18} strokeWidth={2} aria-hidden />
          )}
          <span>{t("whiteboard.list.batchExport")}</span>
        </button>

        <button
          type="button"
          disabled={disabled}
          onClick={onDelete}
          className="text-danger active:bg-danger-soft flex h-[46px] flex-col items-center justify-center gap-0.5 rounded-[13px] text-[11px] font-bold transition-colors disabled:opacity-40"
        >
          <Trash2 size={18} strokeWidth={2} aria-hidden />
          <span>{t("whiteboard.list.batchDelete")}</span>
        </button>
      </div>
    </div>,
    document.body
  );
}
