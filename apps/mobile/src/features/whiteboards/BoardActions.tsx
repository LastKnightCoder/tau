import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import {
  AudioLines,
  BookOpen,
  ChevronDown,
  ChevronUp,
  Columns2,
  Eye,
  FileDown,
  FileImage,
  FileUp,
  FolderDown,
  Frame,
  Grid2X2,
  ImagePlus,
  Link2,
  ListTree,
  LogOut,
  Maximize,
  MonitorPlay,
  MoveUpRight,
  Network,
  PenLine,
  Plus,
  Presentation,
  Search,
  Shapes,
  SlidersHorizontal,
  Sparkles,
  SquareDashedMousePointer,
  Type,
  Users,
  Video,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  ARROW_TOOL_ID,
  AudioUtil,
  COLUMN_TOOL_ID,
  GEOMETRY_TOOL_ID,
  ImageUtil,
  RICHTEXT_TOOL_ID,
  SELECT_TOOL_ID,
  ShapeChoices,
  VideoUtil,
  createBoardFindSource,
  type BoardFindResults,
  type WhiteboardRef,
} from "@tau/whiteboard";
import type { createWhiteboardBinding } from "@tau/whiteboard/collaboration";
import { browserMediaInfo, type WhiteboardCapture } from "@tau/whiteboard/extensions";
import { bytesToBase64, imageMimeFromBytes } from "@tau/collaboration";
import { exportShareFile } from "../../services/tauri";
import { useMobileI18n } from "../../services/i18n-react";
import { toast } from "../../components/toast";
import BottomSheet from "../../components/BottomSheet";
import { useNavigator } from "../../router";
import { useWindowClass } from "../../router/windowClass";
import type { MobileBoardSession } from "./session";
import { ReferencePicker } from "./BoardReferences";
import { checkedUrl, openBoardSource } from "./boardSource";

type Binding = ReturnType<typeof createWhiteboardBinding>;
export type Panel =
  | "insert"
  | "shapes"
  | "menu"
  | "link"
  | "docs"
  | "reference"
  | "publish"
  | "leave"
  | "restore"
  | "rename"
  | "present";
export type Display = "outline" | "properties" | "grid";

interface Props {
  binding: Binding;
  session: MobileBoardSession;
  control: RefObject<WhiteboardRef | null>;
  capture: RefObject<WhiteboardCapture | null>;
  panel: Panel | null;
  setPanel(value: Panel | null): void;
  display: Display | null;
  toggle(value: Display): void;
  find(): void;
  readonly: boolean;
  select(id: string): void;
}

export function BoardFind({ binding, close }: { binding: Binding; close: () => void }) {
  const { t } = useMobileI18n();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const [count, setCount] = useState(0);
  const results = useRef<BoardFindResults | null>(null);
  const active = useRef(0);

  useEffect(() => {
    const api = binding.board?.extensions?.api;
    if (!api || !query.trim()) {
      setCount(0);
      return;
    }
    const source = createBoardFindSource(api);
    function search() {
      const next = source.search(query.trim());
      results.current = next;
      setCount(next.count);
      setIndex(0);
      active.current = 0;
      if (next.count) next.reveal(0, true);
    }
    search();
    const unsubscribe = source.subscribe(search);
    return () => {
      unsubscribe();
      results.current?.onClose?.(active.current);
      results.current = null;
    };
  }, [binding, query]);

  const jump = (step: number) => {
    if (!count) return;
    const at = (index + step + count) % count;
    setIndex(at);
    active.current = at;
    results.current?.reveal(at, true);
  };

  return (
    <form
      className="wb-float-pill board-find medium:left-auto absolute top-[calc(var(--mobile-safe-top,0px)+60px)] right-3 left-3 z-30 flex items-center gap-1.5 px-2.5 py-1 shadow-[var(--tau-shadow-float)]"
      onSubmit={e => {
        e.preventDefault();
        jump(1);
      }}
    >
      <Search size={15} className="text-ink-3 shrink-0" />
      <input
        autoFocus
        type="search"
        value={query}
        className="text-ink-1 placeholder:text-ink-3 medium:w-[176px] h-8 min-w-0 flex-1 bg-transparent text-[14px] outline-none"
        placeholder={t("whiteboard.searchPage")}
        onChange={e => setQuery(e.target.value)}
      />
      <span className="text-ink-3 px-1 text-[12px] tabular-nums">
        {count ? index + 1 : 0}/{count}
      </span>
      <button
        type="button"
        disabled={!count}
        aria-label={t("whiteboard.previous")}
        onClick={() => jump(-1)}
      >
        <ChevronUp size={16} />
      </button>
      <button type="submit" disabled={!count} aria-label={t("whiteboard.next")}>
        <ChevronDown size={16} />
      </button>
      <button type="button" aria-label={t("whiteboard.closed")} onClick={close}>
        <X size={16} />
      </button>
    </form>
  );
}

export function BoardActions({
  binding,
  session,
  control,
  capture,
  panel,
  setPanel,
  display,
  toggle,
  find,
  readonly,
  select,
}: Props) {
  const { t } = useMobileI18n();
  const nav = useNavigator();
  const isPhone = useWindowClass() === "compact";
  const [busy, setBusy] = useState(false);
  const [value, setValue] = useState("");
  const [revision, redraw] = useState(0);
  const upload = useRef<HTMLInputElement>(null);
  const fileReady = useRef<() => boolean>(() => false);
  const renameFrom = useRef("");
  const [scope, setScope] = useState<string[]>([]);
  const kind = useRef<"image" | "video" | "audio" | "archive">("archive");
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  useEffect(() => {
    if (panel === "publish") {
      setScope([binding.pageId]);
    }
  }, [panel, binding.pageId]);

  const close = useCallback(() => {
    setPanel(null);
    setValue("");
  }, [setPanel]);

  const subscribeReady = useCallback(
    (notify: () => void) => {
      if (!binding.ink || !panel) return () => {};
      const { building, blocks } = binding.ink.model;
      const offBuild = building.subscribe(notify);
      const offPacks = blocks.packs.subscribe(notify);
      return () => {
        offBuild();
        offPacks();
      };
    },
    [binding, panel]
  );
  const blocked = useSyncExternalStore(subscribeReady, () => binding.isBlocked());
  const board = binding.board;
  const runtime = board?.extensions;
  if (!board || !runtime) return null;

  const api = runtime.api;
  const selected = board.selection.selectedElements;
  const manager = board.presentationManager;
  const editable = !readonly && !blocked;
  const title = session.client.getSummary().title;

  const run = async (operation: () => unknown, keep = false) => {
    if (busy) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    try {
      binding.flushInputs();
      await operation();
      if (
        controller.signal.aborted ||
        session.client.isDisposed ||
        panel === "restore" ||
        panel === "publish" ||
        panel === "leave"
      )
        return;
      await session.client.flush();
      if (!keep) close();
      else redraw(v => v + 1);
    } catch (error) {
      if (!controller.signal.aborted)
        toast.error(error instanceof Error ? error.message : t("whiteboard.actionError"));
    } finally {
      setBusy(false);
    }
  };

  function action(
    label: string,
    Icon: LucideIcon,
    execute: () => unknown,
    disabled = false,
    pressed?: boolean
  ) {
    return (
      <button
        type="button"
        className="board-action"
        disabled={disabled || busy}
        aria-pressed={pressed}
        onClick={() => void run(execute)}
      >
        <Icon size={18} />
        <span className="truncate">{label}</span>
      </button>
    );
  }

  function insertTile(
    label: string,
    Icon: LucideIcon,
    toneClass: string,
    onClick: () => void,
    disabled = false
  ) {
    return (
      <button
        type="button"
        disabled={disabled || busy}
        onClick={onClick}
        className="border-line-1 bg-surface active:bg-hover flex flex-col items-center gap-1.5 rounded-[14px] border px-2 py-2.5 text-center transition-colors disabled:opacity-40"
      >
        <span className={`grid h-9 w-9 place-items-center rounded-[11px] ${toneClass}`}>
          <Icon size={18} strokeWidth={1.9} />
        </span>
        <span className="text-ink-1 text-[12px] font-semibold">{label}</span>
      </button>
    );
  }

  const openFilePicker = (type: typeof kind.current) => {
    const input = upload.current;
    if (!input) return;
    kind.current = type;
    fileReady.current = api.captureSubmission();
    if (type === "image") {
      input.accept = "image/png,image/jpeg,image/gif,image/webp,image/bmp,image/avif";
    } else if (type === "archive") {
      input.accept = ".tau-whiteboard,.zip,application/zip,.json,application/json";
    } else {
      input.accept = `${type}/*`;
    }
    input.click();
  };

  const link = (next: Panel, Icon: LucideIcon, label: string) => (
    <button
      type="button"
      className="board-action"
      disabled={busy}
      onClick={() => {
        if (next === "rename") renameFrom.current = title;
        setValue(next === "rename" ? title : "");
        setPanel(next);
      }}
    >
      <Icon size={18} />
      <span className="truncate">{label}</span>
    </button>
  );

  const command = (name: string, label: string, Icon: LucideIcon) =>
    action(label, Icon, () => runtime.execute(name), !runtime.isCommandEnabled(name));

  async function share(blob: Blob, archive: boolean) {
    const fileName = (title || "whiteboard") + (archive ? ".tau-board.zip" : ".png");
    await exportShareFile({
      title,
      fileName,
      mimeType: archive ? "application/zip" : "image/png",
      base64Data: bytesToBase64(new Uint8Array(await blob.arrayBuffer())),
    });
  }

  const png = async (selection: boolean) => {
    const ids = (selection ? selected : api.children).map(item => item.id);
    if (!ids.length || !capture.current || !active.current)
      throw new Error(t("whiteboard.actionError"));
    const image = await capture.current({ ids }, active.current.signal);
    await share(image.blob, false);
  };

  const place = async (file: File) => {
    const type = kind.current;
    const canSubmit = fileReady.current;
    if (!editable || !canSubmit()) throw new Error(t("whiteboard.pageError"));
    if (type === "image") {
      const mime = imageMimeFromBytes(new Uint8Array(await file.slice(0, 32).arrayBuffer()));
      if (!mime) throw new Error(t("whiteboard.imageError"));
      const size = await browserMediaInfo.imageInfo(file);
      if (!size?.height || !size.width || !canSubmit()) throw new Error(t("whiteboard.imageError"));
      await session.insertImage(file, mime, src => {
        if (!canSubmit()) throw new Error(t("whiteboard.imageError"));
        api.setActiveTool(SELECT_TOOL_ID);
        const id = ImageUtil.placeImage(api, src, size);
        api.select([id]);
      });
      return;
    }
    if (type === "archive") {
      const ids = await binding.importFile(file, true);
      if (ids.length) {
        await session.client.flush();
        binding.switchPage(ids[0]);
        select(ids[0]);
      }
      return;
    }
    api.setActiveTool(SELECT_TOOL_ID);
    const host = {
      ...browserMediaInfo,
      upload: (blob: File) => session.uploadResource({ name: blob.name, mime: blob.type, blob }),
    };
    if (type === "video") await VideoUtil.insertVideo(file, api, host);
    else await AudioUtil.insertAudio(file, api, host);
  };

  function apply() {
    const text = value.trim();
    if (!text) return;
    if (panel === "rename") {
      const old = session.client.model.read().title;
      if (old !== renameFrom.current) throw new Error(t("whiteboard.list.changed"));
      binding.submit([{ type: "edit_title", edit: { offset: 0, remove: old.length, text } }]);
    } else if (panel === "link") {
      const url = checkedUrl(text);
      const id = crypto.randomUUID(),
        v = api.viewPort;
      api.setActiveTool(SELECT_TOOL_ID);
      api.apply({
        type: "insert_node",
        path: [api.children.length],
        node: {
          type: "webview",
          id,
          url,
          x: v.minX + v.width / 2 - 140,
          y: v.minY + v.height / 2 - 60,
          width: 280,
          height: 120,
        },
      });
      api.select([id]);
    }
  }

  const shape = binding.model.read().pages.find(p => p.id === binding.pageId)?.sketch;
  const frames = api.children.filter(e => e.type === "frame");
  const slide = () => {
    const item = manager.createFrameFromSelectedElements(board);
    if (!item) throw new Error(t("whiteboard.actionError"));
    return item;
  };
  const current = selected.length === 1 ? selected[0] : null;
  const room = session.room;
  const exitLabel = t(room?.owner ? "whiteboard.endRoom" : "whiteboard.leaveRoom");

  const pageTitle =
    panel === "shapes"
      ? t("whiteboard.detail.geometry")
      : panel === "insert"
        ? t("whiteboard.detail.insertTitle")
        : panel === "leave"
          ? exitLabel
          : panel === "restore"
            ? t("whiteboard.restoreRoom")
            : panel === "publish"
              ? t("whiteboard.publish")
              : panel === "present"
                ? t("whiteboard.present")
                : panel === "rename"
                  ? t("whiteboard.rename")
                  : panel === "link"
                    ? t("whiteboard.link")
                    : panel === "docs"
                      ? t("whiteboard.docs")
                      : panel === "reference"
                        ? t("whiteboard.reference")
                        : t("whiteboard.detail.menuTitle");

  return (
    <BottomSheet
      open={!!panel}
      dismissible={!busy}
      onClose={() => {
        if (!busy) close();
      }}
      title={pageTitle}
    >
      <div className="board-action-sheet overflow-y-auto px-1 pb-2">
        <input
          type="file"
          hidden
          ref={upload}
          onChange={e => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (file) void run(() => place(file));
          }}
        />
        {(busy || ((panel === "insert" || panel === "shapes") && !editable)) && (
          <div role="status" className="text-ink-2 py-2 text-[13px]">
            {t("whiteboard.pending")}
          </div>
        )}

        {/* 统一插入面板（+）：告别双 ⋯ 杂物抽屉 */}
        {panel === "insert" && editable && (
          <>
            <h3>{t("whiteboard.detail.insertThinking")}</h3>
            <div className="grid grid-cols-3 gap-2">
              {insertTile(
                t("whiteboard.detail.textNote"),
                Type,
                "bg-accent-soft text-accent-text",
                () => {
                  api.setActiveTool(RICHTEXT_TOOL_ID);
                  close();
                }
              )}
              {insertTile(
                t("whiteboard.mind"),
                Network,
                "bg-tag-1-soft text-tag-1",
                () => void run(() => runtime.execute("tau.tool.mind")),
                !runtime.isCommandEnabled("tau.tool.mind")
              )}
              {!session.room &&
                insertTile(t("whiteboard.docs"), BookOpen, "bg-tag-2-soft text-tag-2", () =>
                  setPanel("docs")
                )}
              {!session.room &&
                insertTile(
                  t("whiteboard.reference"),
                  Presentation,
                  "bg-tag-3-soft text-tag-3",
                  () => setPanel("reference")
                )}
              {insertTile(t("whiteboard.column"), Columns2, "bg-tag-4-soft text-tag-4", () => {
                api.setActiveTool(COLUMN_TOOL_ID);
                close();
              })}
              {insertTile(
                t("whiteboard.frame"),
                Frame,
                "bg-tag-5-soft text-tag-5",
                () => void run(() => runtime.execute("tau.tool.frame")),
                !runtime.isCommandEnabled("tau.tool.frame")
              )}
            </div>

            <h3>{t("whiteboard.detail.insertMedia")}</h3>
            <div className="grid grid-cols-3 gap-2">
              {insertTile(t("whiteboard.detail.geometry"), Shapes, "bg-hover text-ink-1", () => {
                setPanel("shapes");
              })}
              {insertTile(t("whiteboard.detail.arrow"), MoveUpRight, "bg-hover text-ink-1", () => {
                api.setActiveTool(ARROW_TOOL_ID);
                close();
              })}
              {insertTile(t("whiteboard.image"), ImagePlus, "bg-tag-1-soft text-tag-1", () =>
                openFilePicker("image")
              )}
              {insertTile(t("whiteboard.web"), Link2, "bg-tag-2-soft text-tag-2", () => {
                setValue("");
                setPanel("link");
              })}
              {insertTile(t("whiteboard.video"), Video, "bg-tag-3-soft text-tag-3", () =>
                openFilePicker("video")
              )}
              {insertTile(t("whiteboard.audio"), AudioLines, "bg-tag-4-soft text-tag-4", () =>
                openFilePicker("audio")
              )}
            </div>
          </>
        )}

        {panel === "shapes" && editable && (
          <div className="board-shapes grid grid-cols-5 gap-1">
            <ShapeChoices
              current={api.activeToolOptions?.geometryType}
              onSelect={item => {
                api.setActiveTool(GEOMETRY_TOOL_ID, { ...item });
                close();
              }}
            />
          </div>
        )}
        {panel === "menu" && (
          <>
            <h3>{t("whiteboard.view")}</h3>
            <div className="board-actions">
              {action(t("whiteboard.searchPage"), Search, find)}
              {action(t("whiteboard.full"), Maximize, () =>
                control.current?.fitAllElements(32, false)
              )}
              {action(
                t("whiteboard.outline"),
                ListTree,
                () => toggle("outline"),
                false,
                display === "outline"
              )}
              {editable &&
                !isPhone &&
                action(
                  t("whiteboard.properties"),
                  SlidersHorizontal,
                  () => toggle("properties"),
                  false,
                  display === "properties"
                )}
              {editable &&
                action(
                  t("whiteboard.sketch"),
                  Sparkles,
                  () =>
                    binding.submit([
                      {
                        type: "set_page_sketch",
                        id: binding.pageId,
                        sketch: {
                          mode: shape?.mode === "sketch" ? "normal" : "sketch",
                          level: shape?.level ?? "natural",
                        },
                      },
                    ]),
                  false,
                  shape?.mode === "sketch"
                )}
              {link("present", MonitorPlay, t("whiteboard.present"))}
              {editable &&
                command(
                  "tau.selection.select-all",
                  t("whiteboard.selectAll"),
                  SquareDashedMousePointer
                )}
              {editable && !session.standalone && link("rename", PenLine, t("whiteboard.rename"))}
              {action(
                t("whiteboard.grid"),
                Grid2X2,
                () => toggle("grid"),
                false,
                display === "grid"
              )}
              {current &&
                (current.entity || current.type === "webview" || current.source?.entity) &&
                action(t("whiteboard.openSource"), Eye, () =>
                  openBoardSource(session, nav, current)
                )}
            </div>

            <h3>{t("whiteboard.share")}</h3>
            {room && room.status() !== "connected" && (
              <p role="status" className="text-ink-2 mb-2 text-[13px]">
                {t(
                  room.status() === "blocked"
                    ? "whiteboard.roomBlocked"
                    : room.status() === "pending"
                      ? "whiteboard.roomPending"
                      : "whiteboard.roomOffline"
                )}
              </p>
            )}
            <div className="board-actions">
              {editable && !session.room && !session.client.doc.share.has("meta") && (
                <button
                  type="button"
                  className="board-action"
                  disabled={busy}
                  onClick={() => {
                    setScope([binding.pageId]);
                    setPanel("publish");
                  }}
                >
                  <Users size={18} />
                  <span>{t("whiteboard.publish")}</span>
                </button>
              )}
              {action(t("whiteboard.png"), FileImage, () => png(false), !board.children.length)}
              {!!selected.length && action(t("whiteboard.selectedPng"), FileImage, () => png(true))}
              {action(t("whiteboard.archive"), FileDown, async () =>
                share(await binding.exportFile(), true)
              )}
              {editable && !session.standalone && (
                <button
                  type="button"
                  className="board-action"
                  disabled={busy}
                  onClick={() => openFilePicker("archive")}
                >
                  <FileUp size={18} />
                  <span>{t("whiteboard.importArchive")}</span>
                </button>
              )}
              {room &&
                editable &&
                action(t("whiteboard.keepCopy"), FolderDown, async () => {
                  const id = await room.keep(false);
                  close();
                  nav.push("whiteboard", { kind: "document", id });
                })}
              {room && editable && link("leave", LogOut, exitLabel)}
              {room?.hasRetained() && link("restore", FolderDown, t("whiteboard.restoreRoom"))}
            </div>
          </>
        )}

        {room && (panel === "leave" || panel === "restore") && (
          <div className="grid gap-3 pt-1">
            <p className="text-ink-2 text-[13.5px] leading-relaxed">
              {t(
                panel === "restore"
                  ? "whiteboard.restoreHint"
                  : room.owner
                    ? room.bound
                      ? session.standalone
                        ? "whiteboard.endStandaloneHint"
                        : "whiteboard.endOriginalHint"
                      : "whiteboard.endHint"
                    : "whiteboard.leaveHint"
              )}
            </p>
            <button
              type="button"
              className="bg-accent text-ink-inverse h-11 rounded-[12px] font-bold"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  if (panel === "restore") {
                    await room.restore();
                    close();
                    void nav.goBack("ui");
                  } else {
                    const id = await room.keep(true);
                    close();
                    nav.replace("whiteboard", { kind: "document", id });
                  }
                }, true)
              }
            >
              {panel === "restore" ? t("whiteboard.restoreRoom") : exitLabel}
            </button>
          </div>
        )}

        {panel === "publish" && (
          <div className="grid gap-2.5 pt-1">
            <p className="text-ink-2 text-[13px] leading-relaxed">{t("whiteboard.publishHint")}</p>
            <div className="space-y-1.5">
              {session.client.model.read().pages.map(item => (
                <label
                  className="border-line-1 bg-surface flex min-h-11 items-center gap-3 rounded-[12px] border px-3"
                  key={item.id}
                >
                  <input
                    type="checkbox"
                    disabled={busy}
                    checked={scope.includes(item.id)}
                    onChange={() =>
                      setScope(previous =>
                        previous.includes(item.id)
                          ? previous.filter(id => id !== item.id)
                          : [...previous, item.id]
                      )
                    }
                  />
                  <span className="truncate text-[14px]">
                    {item.title || t("whiteboard.title")}
                  </span>
                </label>
              ))}
            </div>
            <button
              type="button"
              className="bg-accent text-ink-inverse mt-1 h-11 rounded-[12px] font-bold disabled:opacity-45"
              disabled={busy || !scope.length || !editable}
              onClick={() =>
                void run(async () => {
                  const { publishBoard } = await import("./publishBoard");
                  const id = await publishBoard(
                    session,
                    session.client.model
                      .read()
                      .pages.filter(p => scope.includes(p.id))
                      .map(p => p.id)
                  );
                  if (!session.client.isDisposed) {
                    close();
                    nav.replace("whiteboard", { kind: "room", id });
                  }
                }, true)
              }
            >
              {t("whiteboard.publish")}
            </button>
          </div>
        )}

        {(panel === "link" || panel === "rename") && (
          <form
            className="flex gap-2 pt-1"
            onSubmit={e => {
              e.preventDefault();
              if (editable) void run(apply);
            }}
          >
            <input
              autoFocus
              className="border-line-1 bg-surface text-ink-1 focus:border-accent h-11 min-w-0 flex-1 rounded-[12px] border px-3 text-[15px] outline-none"
              type={panel === "link" ? "url" : "text"}
              placeholder={pageTitle}
              aria-label={pageTitle}
              value={value}
              onChange={e => setValue(e.target.value)}
            />
            <button
              type="submit"
              disabled={busy || !editable || !value.trim()}
              className="bg-accent text-ink-inverse h-11 shrink-0 rounded-[12px] px-4 text-[14px] font-bold disabled:opacity-45"
            >
              {t("whiteboard.done")}
            </button>
          </form>
        )}

        {editable && (panel === "docs" || panel === "reference") && (
          <ReferencePicker api={api} session={session} boards={panel === "reference"} run={run} />
        )}

        {panel === "present" && (
          <div className="grid gap-2 pt-1" key={revision}>
            {editable && (
              <div className="board-actions">
                {action(
                  t("whiteboard.playFrames"),
                  Frame,
                  () => {
                    const next = manager.addSequence(
                      title || t("whiteboard.present"),
                      frames.map(item => ({ id: crypto.randomUUID(), elements: [item.id] }))
                    );
                    manager.startPresentationMode(next.id);
                  },
                  !frames.length
                )}
                {action(
                  t("whiteboard.addShow"),
                  Plus,
                  () => manager.addSequence(title || t("whiteboard.present"), [slide()]),
                  !selected.length
                )}
              </div>
            )}
            {!manager.sequences.length && (
              <div className="text-ink-2 py-4 text-center text-[13px]">
                {t("whiteboard.emptyShow")}
              </div>
            )}
            {manager.sequences.map(sequence => (
              <div className="flex items-center gap-2" key={sequence.id}>
                <button
                  type="button"
                  className="board-action min-w-0 flex-1"
                  disabled={busy}
                  onClick={() => void run(() => manager.startPresentationMode(sequence.id))}
                >
                  <MonitorPlay size={18} />
                  <span className="truncate">
                    {sequence.name} · {sequence.frames.length}
                  </span>
                </button>
                {editable && (
                  <button
                    type="button"
                    className="text-accent-text min-h-11 shrink-0 px-2 text-[13px] font-semibold disabled:opacity-40"
                    disabled={busy || !selected.length}
                    onClick={() =>
                      void run(
                        () =>
                          manager.updateSequence({
                            ...sequence,
                            frames: [...sequence.frames, slide()],
                          }),
                        true
                      )
                    }
                  >
                    {t("whiteboard.addSlide")}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </BottomSheet>
  );
}
