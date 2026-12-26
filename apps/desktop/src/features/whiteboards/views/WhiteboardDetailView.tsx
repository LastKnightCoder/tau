import useSettingStore from "@/stores/useSettingStore";
import { resolveWhiteboardDocumentPage } from "@/commands/whiteboard-document";
import type { WhiteboardElementSnapshot } from "@tau/collaboration";
/**
 * 白板详情（多页）：一整张画布纸面，页签条浮在纸内左下角（与右下状态栏同款 chrome，一左一右），
 * 元素树展开时让到停靠栏右侧；演示时与状态栏一起收起。
 *
 * 页面参数：id = 白板 id，page = 当前页（子白板）id，缺省为上次停留页 → 第一页。
 * 同一块白板内切页经栈机原位更新参数，不进后退历史；停留页记回主进程（查看状态，不刷新更新时间）。
 * 标题栏面包屑「上级白板 › … › 白板名 / 页名」：上级来自 trail（画布里嵌入的白板卡片一路点进来的链），
 * 点上级回到那一级当时的页并定位来源卡片；点当前白板名打开编辑信息。切页保留 trail。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronRight } from "lucide-react";
import { ConfirmDialog, Input, Loading, Menu, toast } from "@tau/ui";
import { usePage, usePageBreadcrumb, usePageParams } from "@/page/PageProvider";
import { BoardCanvas, type BoardCanvasHandle } from "../components/BoardCanvas";
import { useVideoDeleteImpact } from "@/features/video-note-share/components/VideoDeleteImpact";
import { useBoardSheets } from "../useBoardSheets";
import { SheetBar, type SheetId } from "../components/SheetBar";
import { OutlineToggle } from "../components/OutlineToggle";
import { ShelfToggle } from "../components/ShelfToggle";
import {
  DocumentHostContext,
  WHITEBOARD_PAGE_HOST,
} from "@/features/shared/whiteboard/components/Document/DocumentHostContext";
import { WhiteboardInfoDialog } from "../components/WhiteboardInfoDialog";
import { parseTrail, rankTags, type TrailStep, type WhiteboardInfo } from "../model";
import type { WhiteboardDirectoryEntry } from "@/types";
import {
  WhiteboardNavContext,
  requestReveal,
  trailStepParams,
  type WhiteboardNav,
} from "../navigation";
import {
  useWhiteboardTabs,
  useWhiteboardMutations,
  useWhiteboardPageMutations,
  useWhiteboardDirectory,
} from "../queries";

import { useWhiteboardChromeI18n, whiteboardChromeTranslator } from "../i18n-chrome";
import { displayTitle } from "../format";
import { useWhiteboardI18n, type WhiteboardTranslator } from "../i18n";
import { useAppContextProvider } from "@/hooks/useAppContextProvider";

const PAGE_KEY = "whiteboard-detail";

export function WhiteboardDetailView() {
  const { id, page, roomPage, trail } = usePageParams<{
    id: number;
    page?: number;
    roomPage?: string;
    trail?: string;
  }>();
  return <Detail key={id} id={id} page={roomPage ?? page} trailParam={trail} />;
}

function Detail({ id, page, trailParam }: { id: number; page?: SheetId; trailParam?: string }) {
  const { t } = useWhiteboardI18n();
  const { t: chromeT } = useWhiteboardChromeI18n();
  const { navigator } = usePage();
  const { board, loading } = useWhiteboardTabs(id);
  const pageMutations = useWhiteboardPageMutations(id);
  const mutations = useWhiteboardMutations();
  const { items } = useWhiteboardDirectory();
  const canvasRef = useRef<BoardCanvasHandle>(null);
  const [info, setInfo] = useState<WhiteboardInfo | null>(null);
  const [newPageName, setNewPageName] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ id: SheetId; name: string } | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const videoDelete = useVideoDeleteImpact(
    deleteOpen && deleteTarget && typeof deleteTarget.id === "number"
      ? { kind: "whiteboard-page", id: deleteTarget.id }
      : null
  );
  const [deleting, setDeleting] = useState(false);
  const [presenting, setPresenting] = useState(false);
  const [dockWidth, setDockWidth] = useState(0);

  const databaseName = useSettingStore(state => state.setting.database.active);
  const { pages, activeId, activePage, header, shared, title } = useBoardSheets(
    board,
    databaseName,
    page
  );
  const documentId = header?.data.documentId;
  useAppContextProvider("whiteboard-detail", "白板详情", () =>
    board
      ? {
          whiteboardId: board.id,
          title,
          documentId: board.documentId ?? documentId ?? null,
          activePageId: activeId,
          activePageName: activePage?.name ?? null,
          pages,
        }
      : null
  );
  const documentPage = (contentId: SheetId) => {
    const pageId = pages.find(item => item.id === contentId)?.pageId;
    if (!pageId || !canvasRef.current?.document) throw new Error("白板文档尚未就绪");
    return { pageId, api: canvasRef.current.document };
  };
  const addPage = async (name: string) => {
    if (!documentId) return pageMutations.add(name);
    const api = canvasRef.current?.document;
    if (!api) throw new Error("白板文档尚未就绪");
    const { createdIds } = await api.submit([{ type: "create_page", title: name }]);
    return shared
      ? createdIds[0]
      : resolveWhiteboardDocumentPage(databaseName, documentId, createdIds[0]);
  };
  const renamePage = async (contentId: SheetId, name: string) => {
    if (!documentId && typeof contentId === "number") return pageMutations.rename(contentId, name);
    const { pageId, api } = documentPage(contentId),
      current = api.snapshot().pages.find(page => page.id === pageId);
    if (!current) throw new Error("画板页已失效");
    await api.submit([
      {
        type: "edit_page_title",
        id: pageId,
        edit: { offset: 0, remove: current.title.length, text: name },
      },
    ]);
  };
  const removePage = async (contentId: SheetId) => {
    if (!documentId && typeof contentId === "number") return pageMutations.remove(contentId);
    const { pageId, api } = documentPage(contentId),
      snapshot = api.snapshot(),
      target = snapshot.pages.find(page => page.id === pageId);
    if (!target || snapshot.pages.length <= 1) throw new Error("白板至少保留一页");
    const ids = (nodes: readonly WhiteboardElementSnapshot[]): string[] =>
      nodes.flatMap(node => [node.id, ...ids(node.children)]);
    await api.submit([
      {
        type: "remove_page",
        id: pageId,
        observedElementIds: ids([...target.children, ...target.recovery]),
      },
    ]);
  };
  const reorderPages = async (ids: SheetId[]) => {
    if (!documentId && ids.every(id => typeof id === "number")) return pageMutations.reorder(ids);
    const api = canvasRef.current?.document;
    if (!api || api.snapshot().pages.length !== ids.length)
      throw new Error("页面列表已变化，请重试");
    const pageIds = ids.map(id => documentPage(id).pageId);
    if (new Set(pageIds).size !== pageIds.length) throw new Error("页面顺序无效");
    await api.submit(pageIds.map(id => ({ type: "move_page", id })));
  };

  // 记住停留页（从列表点某一页进来、或切页后）
  useEffect(() => {
    if (!board || typeof activeId !== "number" || board.activeWhiteboardContentId === activeId)
      return;
    void pageMutations.setActive(activeId).catch(() => undefined);
  }, [board, activeId, pageMutations]);

  const go = useCallback(
    (pageId: SheetId) => {
      const current = navigator.current();
      if (current?.key === PAGE_KEY && current.params.id === id)
        navigator.push(PAGE_KEY, {
          id,
          ...(typeof pageId === "string" ? { roomPage: pageId } : { page: pageId }),
          trail: trailParam,
        });
    },
    [navigator, id, trailParam]
  );

  const trail = useMemo(() => parseTrail(trailParam), [trailParam]);
  const nav = useMemo<WhiteboardNav | null>(
    () => (typeof activeId !== "number" ? null : { boardId: id, pageId: activeId, trail }),
    [id, activeId, trail]
  );
  const itemById = useMemo(() => new Map((items ?? []).map(item => [item.id, item])), [items]);
  const backTo = useCallback(
    (index: number) => {
      const step = trail[index];
      requestReveal(step.pageId, step.elementId);
      navigator.push(PAGE_KEY, trailStepParams(trail, index));
    },
    [navigator, trail]
  );

  // ⌃PageUp / ⌃PageDown 切页（同浏览器标签页；仅本页在栈顶时）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const top = navigator.current();
      if (top?.key !== PAGE_KEY || top.params.id !== id || e.defaultPrevented) return;
      if (!e.ctrlKey || (e.key !== "PageUp" && e.key !== "PageDown")) return;
      const index = pages.findIndex(p => p.id === activeId);
      const next = pages[index + (e.key === "PageDown" ? 1 : -1)];
      e.preventDefault();
      if (next) go(next.id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigator, id, pages, activeId, go]);

  const breadcrumb = useMemo(
    () =>
      board ? (
        <span className="text-tau-meta flex min-w-0 items-center gap-1.5">
          <OutlineToggle />
          <ShelfToggle />
          <TrailCrumbs trail={trail} itemById={itemById} onSelect={backTo} />
          <button
            type="button"
            title={t("edit")}
            onClick={() => {
              setInfo({
                title: canvasRef.current?.document?.snapshot().title ?? board.title,
                description: board.description ?? "",
                tags: board.tags,
              });
            }}
            className="text-ink-1 hover:bg-hover min-w-0 truncate rounded-[6px] px-1.5 py-0.5 font-medium"
          >
            {displayTitle({ title }, t)}
          </button>
          {pages.length > 1 && activePage && (
            <>
              <span className="text-ink-3">/</span>
              <span className="text-ink-2 min-w-0 truncate">{activePage.name || t("unnamed")}</span>
            </>
          )}
        </span>
      ) : null,
    [board, title, pages.length, activePage, trail, itemById, backTo, t]
  );
  usePageBreadcrumb(PAGE_KEY, breadcrumb);

  const knownTags = useMemo(() => rankTags(items ?? []).map(t => t.name), [items]);
  if (loading) return <Loading />;
  if (!board || activeId === null || !header)
    return <div className="text-ink-2 p-6">{chromeT("chrome.readFailed")}</div>;

  const fail = (key: Parameters<typeof whiteboardChromeTranslator.t>[0]) => () =>
    toast.error(whiteboardChromeTranslator.t(key));

  return (
    <div className="relative flex h-full min-h-0 flex-col px-4 pt-1 pb-4">
      <div className="wb-sheet-area bg-surface shadow-card rounded-tau-lg relative min-h-0 flex-1 overflow-hidden">
        <WhiteboardNavContext value={nav}>
          <DocumentHostContext value={WHITEBOARD_PAGE_HOST}>
            <BoardCanvas
              key={documentId ?? activeId}
              id={header.id}
              header={header}
              ref={canvasRef}
              standalone
              onPresentationModeChange={setPresenting}
              onDockWidthChange={setDockWidth}
            />
          </DocumentHostContext>
        </WhiteboardNavContext>

        {/* 页签条：纸内左下，让开元素树停靠栏；右侧给状态栏（约 340px）留位，页多时页签横向滚动 */}
        {!presenting && (
          <SheetBar
            className="wb-sheet-tabs absolute bottom-3 z-[7]"
            style={{
              left: dockWidth + 12,
              maxWidth: `max(200px, calc(100% - ${dockWidth + 12}px - 364px))`,
            }}
            pages={pages}
            textBinding={
              documentId
                ? id => {
                    const { pageId, api } = documentPage(id);
                    return api.pageTitle(pageId);
                  }
                : undefined
            }
            activeId={activeId}
            onSelect={pageId => pageId !== activeId && go(pageId)}
            onAdd={() => setNewPageName("")}
            onRename={(pageId, name) =>
              void renamePage(pageId, name).catch(fail("chrome.page.renameFailed"))
            }
            onDuplicate={pageId =>
              void (async () => {
                if (documentId) {
                  const { pageId: source, api } = documentPage(pageId);
                  const copied = await api.duplicatePage(source);
                  go(
                    shared
                      ? copied
                      : await resolveWhiteboardDocumentPage(databaseName, documentId, copied)
                  );
                  return;
                }
                if (typeof pageId !== "number") throw new Error("白板文档尚未就绪");
                if (pageId === activeId) await canvasRef.current?.flush();
                go(await pageMutations.duplicate(pageId));
              })().catch(fail("chrome.page.copyFailed"))
            }
            onDelete={pageId => {
              setDeleteTarget(pages.find(p => p.id === pageId) ?? null);
              setDeleteOpen(true);
            }}
            onReorder={ids => void reorderPages(ids).catch(fail("chrome.page.sortFailed"))}
          />
        )}
      </div>

      <ConfirmDialog
        open={newPageName !== null}
        onOpenChange={open => !open && setNewPageName(null)}
        title={chromeT("chrome.page.new")}
        size="sm"
        description={
          <Input
            data-autofocus
            aria-label={chromeT("chrome.page.name")}
            placeholder={chromeT("chrome.page.nameHint")}
            value={newPageName ?? ""}
            onChange={event => setNewPageName(event.target.value)}
          />
        }
        confirmText={chromeT("chrome.page.create")}
        confirmDisabled={!newPageName?.trim()}
        onConfirm={async () => {
          const name = newPageName?.trim();
          if (!name) return;
          try {
            go(await addPage(name));
          } catch (error) {
            toast.error(
              error instanceof Error
                ? error.message
                : whiteboardChromeTranslator.t("chrome.page.createFailed")
            );
            throw error;
          }
        }}
      />

      <ConfirmDialog
        open={deleteOpen}
        onOpenChange={next => !next && setDeleteOpen(false)}
        title={chromeT("chrome.page.delete")}
        context={deleteTarget?.name || chromeT("chrome.unnamed")}
        description={
          <>
            {chromeT("chrome.page.deleteDescription")}
            {videoDelete.description}
          </>
        }
        confirmDisabled={!videoDelete.ready}
        impact={chromeT(board.documentId ? "chrome.page.undoable" : "chrome.page.irreversible")}
        danger
        confirmText={chromeT("chrome.delete")}
        loading={deleting}
        onConfirm={async () => {
          if (!deleteTarget) return;
          const index = pages.findIndex(p => p.id === deleteTarget.id);
          const neighbor = pages[index + 1] ?? pages[index - 1];
          setDeleting(true);
          try {
            await removePage(deleteTarget.id);
            if (deleteTarget.id === activeId && neighbor) go(neighbor.id);
            setDeleteOpen(false);
            toast.success(
              whiteboardChromeTranslator.t("chrome.deleted", {
                name: deleteTarget.name || whiteboardChromeTranslator.t("chrome.unnamed"),
              })
            );
          } catch {
            toast.error(whiteboardChromeTranslator.t("chrome.deleteFailed"));
          } finally {
            setDeleting(false);
          }
        }}
      />

      <WhiteboardInfoDialog
        open={info !== null}
        initial={info}
        knownTags={knownTags}
        onClose={() => setInfo(null)}
        onSubmit={async next => {
          if (!info) return;
          const canvas = canvasRef.current;
          if (documentId && !canvas?.document) throw new Error("白板文档尚未就绪");
          await mutations.saveInfo({ id, ...info }, next, canvas ?? undefined);
          toast.success(whiteboardChromeTranslator.t("chrome.saved"));
        }}
      />
    </div>
  );
}

/** 链上最多平铺的上级数，多出的中间级折进「…」菜单（保留第一级与最近两级） */
const MAX_CRUMBS = 3;

function stepLabel(
  step: TrailStep,
  item: WhiteboardDirectoryEntry | undefined,
  t: WhiteboardTranslator["t"]
) {
  if (!item) return t("title");
  const title = displayTitle(item, t);
  if (item.whiteboardContentList.length <= 1) return title;
  const page = item.whiteboardContentList.find(p => p.id === step.pageId);
  return page ? `${title} · ${page.name || t("unnamed")}` : title;
}

/** 上级白板面包屑：点击回到那一级当时的页 */
function TrailCrumbs({
  trail,
  itemById,
  onSelect,
}: {
  trail: TrailStep[];
  itemById: Map<number, WhiteboardDirectoryEntry>;
  onSelect(index: number): void;
}) {
  const { t } = useWhiteboardI18n();
  if (!trail.length) return null;
  const indexes = trail.map((_, i) => i);
  const folded = trail.length > MAX_CRUMBS ? indexes.slice(1, trail.length - (MAX_CRUMBS - 1)) : [];
  const shown = indexes.filter(i => !folded.includes(i));
  const separator = <ChevronRight className="text-ink-3 size-3 shrink-0" strokeWidth={2} />;

  return (
    <>
      {shown.map((index, n) => {
        const label = stepLabel(trail[index], itemById.get(trail[index].boardId), t);
        return (
          <span key={index} className="flex min-w-0 shrink items-center gap-1.5">
            {n === 1 && folded.length > 0 && (
              <>
                <Menu
                  trigger={
                    <button
                      type="button"
                      title={t("trail.more")}
                      className="text-ink-2 hover:bg-hover shrink-0 rounded-[6px] px-1.5 py-0.5"
                    >
                      …
                    </button>
                  }
                >
                  {folded.map(i => (
                    <Menu.Item key={i} onSelect={() => onSelect(i)}>
                      {stepLabel(trail[i], itemById.get(trail[i].boardId), t)}
                    </Menu.Item>
                  ))}
                </Menu>
                {separator}
              </>
            )}
            <button
              type="button"
              title={t("trail.back", { title: label })}
              onClick={() => onSelect(index)}
              className="text-ink-2 hover:text-ink-1 hover:bg-hover max-w-[160px] min-w-0 truncate rounded-[6px] px-1.5 py-0.5"
            >
              {label}
            </button>
            {separator}
          </span>
        );
      })}
    </>
  );
}
