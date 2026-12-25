import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  FolderDown,
  LogOut,
  Users,
  AudioLines,
  BookOpen,
  ChevronDown,
  ChevronUp,
  Columns2,
  Eye,
  FileDown,
  FileImage,
  FileUp,
  Frame,
  Grid2X2,
  Link2,
  ListTree,
  Maximize,
  Minus,
  MonitorPlay,
  Network,
  PenLine,
  Plus,
  Presentation,
  Scan,
  Search,
  SlidersHorizontal,
  SquareDashedMousePointer,
  Video,
  X,
  type LucideIcon,
} from "lucide-react";
import {
  AudioUtil,
  VideoUtil,
  createBoardFindSource,
  SELECT_TOOL_ID,
  type WhiteboardRef,
  type BoardFindResults,
} from "@tau/whiteboard";
import type { createWhiteboardBinding } from "@tau/whiteboard/collaboration";
import { browserMediaInfo, type WhiteboardCapture } from "@tau/whiteboard/extensions";
import { bytesToBase64 } from "@tau/collaboration";
import { exportShareFile } from "../../services/tauri";
import { useMobileI18n } from "../../services/i18n-react";
import { toast } from "../../components/toast";
import BottomSheet from "../../components/BottomSheet";
import { useNavigator } from "../../router";
import type { MobileBoardSession } from "./session";
import { ReferencePicker } from "./BoardReferences";
import { checkedUrl, openBoardSource } from "./boardSource";

type Binding = ReturnType<typeof createWhiteboardBinding>;
export type Panel =
  | "actions"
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
      className="board-find bg-surface flex items-center gap-1 px-3 py-1"
      onSubmit={e => {
        e.preventDefault();
        jump(1);
      }}
    >
      <input
        autoFocus
        type="search"
        value={query}
        className="bg-page h-10 min-w-0 flex-1 rounded-xl px-3"
        placeholder={t("whiteboard.searchPage")}
        onChange={e => setQuery(e.target.value)}
      />
      <span className="text-ink-2 px-1 text-sm tabular-nums">
        {count ? index + 1 : 0}/{count}
      </span>
      <button
        type="button"
        disabled={!count}
        aria-label={t("whiteboard.previous")}
        onClick={() => jump(-1)}
      >
        <ChevronUp />
      </button>
      <button type="submit" disabled={!count} aria-label={t("whiteboard.next")}>
        <ChevronDown />
      </button>
      <button type="button" aria-label={t("whiteboard.closed")} onClick={close}>
        <X />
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
  const [busy, setBusy] = useState(false);
  const [value, setValue] = useState("");
  const [revision, redraw] = useState(0);
  const upload = useRef<HTMLInputElement>(null);
  const [scope, setScope] = useState<string[]>([]);
  const kind = useRef<"video" | "audio" | "archive">("archive");
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const close = useCallback(() => {
    setPanel(null);
    setValue("");
  }, [setPanel]);
  const board = binding.board;
  const runtime = board?.extensions;
  if (!board || !runtime) return null;
  const api = runtime.api;
  const selected = board.selection.selectedElements;
  const manager = board.presentationManager;
  const editable = !readonly && !binding.isBlocked();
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
        <Icon size={20} />
        <span>{label}</span>
      </button>
    );
  }
  const link = (next: Panel, Icon: LucideIcon, label: string) => (
    <button
      type="button"
      className="board-action"
      disabled={busy}
      onClick={() => {
        setValue(next === "rename" ? title : "");
        setPanel(next);
      }}
    >
      <Icon size={20} />
      <span>{label}</span>
    </button>
  );
  const command = (name: string, label: string, Icon: LucideIcon) =>
    action(label, Icon, () => runtime.execute(name), !runtime.isCommandEnabled(name));
  const pick = (type: typeof kind.current, label: string, Icon: LucideIcon) => (
    <button
      className="board-action"
      type="button"
      disabled={busy}
      onClick={() => {
        const input = upload.current;
        if (!input) return;
        kind.current = type;
        input.accept =
          type === "archive" ? ".zip,application/zip,.json,application/json" : type + "/*";
        input.click();
      }}
    >
      <Icon size={20} />
      <span>{label}</span>
    </button>
  );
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
    if (!editable) return;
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
    panel === "leave"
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
                    : t("whiteboard.actions");
  return (
    <BottomSheet
      open={!!panel}
      onClose={() => {
        if (!busy) close();
      }}
      title={pageTitle}
    >
      <div className="board-action-sheet overflow-y-auto px-4 pb-5">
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
        {busy && (
          <div role="status" className="text-ink-2 py-2">
            {t("whiteboard.pending")}
          </div>
        )}
        {panel === "actions" && (
          <>
            <h3>{t("whiteboard.view")}</h3>
            <div className="board-actions">
              {action(t("whiteboard.full"), Maximize, () =>
                control.current?.fitAllElements(32, false)
              )}
              {action(t("whiteboard.searchPage"), Search, find)}
              {action(
                t("whiteboard.outline"),
                ListTree,
                () => toggle("outline"),
                false,
                display === "outline"
              )}
              {action(t("whiteboard.zoomIn"), Plus, () => control.current?.zoomIn())}
              {action(t("whiteboard.zoomOut"), Minus, () => control.current?.zoomOut())}
              {action(t("whiteboard.reset"), Scan, () => control.current?.zoomTo(1))}
              {action(
                t("whiteboard.grid"),
                Grid2X2,
                () => toggle("grid"),
                false,
                display === "grid"
              )}
              {link("present", MonitorPlay, t("whiteboard.present"))}
              {current &&
                (current.entity || current.type === "webview" || current.source?.entity) &&
                action(t("whiteboard.openSource"), Eye, () =>
                  openBoardSource(session, nav, current)
                )}
            </div>
            {editable && (
              <>
                <h3>{t("whiteboard.edit")}</h3>
                <div className="board-actions">
                  {command(
                    "tau.selection.select-all",
                    t("whiteboard.selectAll"),
                    SquareDashedMousePointer
                  )}
                  {action(
                    t("whiteboard.properties"),
                    SlidersHorizontal,
                    () => toggle("properties"),
                    false,
                    display === "properties"
                  )}
                  {!session.standalone && link("rename", PenLine, t("whiteboard.rename"))}
                  {action(
                    t("whiteboard.sketch"),
                    PenLine,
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
                </div>
                <h3>{t("whiteboard.insert")}</h3>
                <div className="board-actions">
                  {!session.room && link("docs", BookOpen, t("whiteboard.docs"))}
                  {!session.room && link("reference", Presentation, t("whiteboard.reference"))}
                  {link("link", Link2, t("whiteboard.web"))}
                  {pick("video", t("whiteboard.video"), Video)}
                  {pick("audio", t("whiteboard.audio"), AudioLines)}
                  {command("tau.tool.mind", t("whiteboard.mind"), Network)}
                  {command("tau.tool.frame", t("whiteboard.frame"), Frame)}
                  {action(t("whiteboard.column"), Columns2, () =>
                    api.setActiveTool("tau.column.create")
                  )}
                </div>
              </>
            )}
            <h3>{t("whiteboard.share")}</h3>
            <div className="board-actions">
              {action(t("whiteboard.png"), FileImage, () => png(false), !board.children.length)}
              {!!selected.length && action(t("whiteboard.selectedPng"), FileImage, () => png(true))}
              {action(t("whiteboard.archive"), FileDown, async () =>
                share(await binding.exportFile(), true)
              )}
              {editable &&
                !session.standalone &&
                pick("archive", t("whiteboard.importArchive"), FileUp)}
              {room &&
                editable &&
                action(t("whiteboard.keepCopy"), FolderDown, async () => {
                  const id = await room.keep(false);
                  close();
                  nav.push("whiteboard", { kind: "document", id });
                })}
              {room && editable && link("leave", LogOut, exitLabel)}
              {room?.hasRetained() && link("restore", FolderDown, t("whiteboard.restoreRoom"))}
              {editable && !session.room && (
                <button
                  className="board-action"
                  disabled={busy}
                  onClick={() => {
                    setScope([binding.pageId]);
                    setPanel("publish");
                  }}
                >
                  <Users size={20} />
                  <span>{t("whiteboard.publish")}</span>
                </button>
              )}
            </div>
          </>
        )}
        {room && (panel === "leave" || panel === "restore") && (
          <div className="grid gap-2">
            <p className="text-ink-2 text-sm">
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
              className="text-accent-text min-h-11"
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
          <div className="grid gap-2">
            <p className="text-ink-2 text-sm">{t("whiteboard.publishHint")}</p>
            {session.client.model.read().pages.map(item => (
              <label className="flex min-h-11 items-center gap-3" key={item.id}>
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
                {item.title || t("whiteboard.title")}
              </label>
            ))}
            <button
              type="button"
              className="text-accent-text min-h-11"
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
            className="flex gap-2"
            onSubmit={e => {
              e.preventDefault();
              void run(apply);
            }}
          >
            <input
              autoFocus
              className="bg-page h-11 min-w-0 flex-1 rounded-xl px-3"
              type={panel === "link" ? "url" : "text"}
              placeholder={pageTitle}
              aria-label={pageTitle}
              value={value}
              onChange={e => setValue(e.target.value)}
            />
            <button disabled={busy || !value.trim()} className="text-accent-text px-2">
              {t("whiteboard.done")}
            </button>
          </form>
        )}
        {(panel === "docs" || panel === "reference") && (
          <ReferencePicker api={api} session={session} boards={panel === "reference"} run={run} />
        )}
        {panel === "present" && (
          <div className="grid gap-2" key={revision}>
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
              <div className="text-ink-2 py-4">{t("whiteboard.emptyShow")}</div>
            )}
            {manager.sequences.map(sequence => (
              <div className="flex items-center gap-2" key={sequence.id}>
                <button
                  className="board-action min-w-0 flex-1"
                  disabled={busy}
                  onClick={() => void run(() => manager.startPresentationMode(sequence.id))}
                >
                  <MonitorPlay size={18} />
                  <span>
                    {sequence.name} · {sequence.frames.length}
                  </span>
                </button>
                {editable && (
                  <button
                    className="text-accent-text min-h-11"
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
