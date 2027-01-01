import { useEffect, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { DndProvider } from "react-dnd";
import { HTML5Backend } from "react-dnd-html5-backend";
import { UiProvider } from "@tau/ui";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import Whiteboard from "@tau/whiteboard";
import { createStandardWhiteboardExtensions } from "@tau/whiteboard/extensions";
import {
  createInkWorkspace,
  createWhiteboardBinding,
  prepareBuiltinWhiteboardTypes,
} from "@tau/whiteboard/collaboration";
import type { WhiteboardAPI } from "@tau/whiteboard/author";
import { acceptsHistory, watchCompatibility, readers, type Reader } from "./compatibility";
import { session, roomAccess } from "./session";
import { projectFixed } from "./fixed.mjs";
import { applySelection, type InkEdit } from "./selection";
import { createWriter, type InkWriter } from "./writer";
import { inkExtension, toolId, type Mode, type Settings } from "./extension";
import "@tau/ui/styles.css";
import "../../../../examples/whiteboard/src/style.css";
import "./style.css";

const params = new URLSearchParams(location.search);
const requested = params.get("reader");
const reader: Reader = requested === "a" || requested === "b" ? requested : "current";
const boards = await window.hostInk("boards");
const target = boards.find(item =>
  params.has("copy") ? item.documentId === params.get("copy") : item.primary
);
if (!target) throw Error("没有找到该白板，未切换到其他文档");
const primary = target.primary;
const view = session(target.contentId);
const { client } = view;
const shared = params.get("mode") === "room";
const room = primary && shared;
let canInstall = () => false;
const access = roomAccess(client, () => canInstall());
const side = ["甲", "乙", "丙"][Number(params.get("side"))];
const multi = params.has("multi");
const canDisconnect = multi && !shared && side === "丙";
const initiallyOnline = !canDisconnect || (await window.hostInk("online"));
const settings: Settings = { mode: "pen", color: 3, width: 6, eraserSize: 24 };
const tools: readonly [Mode, string][] = [
  ["pen", "压感笔"],
  ["mono", "等宽笔"],
  ["high", "荧光笔"],
  ["cut", "局部擦除"],
  ["remove", "整笔擦除"],
  ["lasso", "套索"],
];
const container = document.getElementById("root");
if (!container) throw Error("缺少验证容器");
const root = createRoot(container);
let api: WhiteboardAPI;
const errors = new EventTarget();
function report(error: unknown) {
  errors.dispatchEvent(new CustomEvent("problem", { detail: String(error) }));
}
function RoomStatus({ remote }: { remote: ReturnType<typeof access.connect> }) {
  const state = useSyncExternalStore(remote.subscribe, remote.getSnapshot);
  const confirmed = state.phase === "synced" && !state.unsynced;
  return (
    <button className="lab-sync" title="立即同步房间" onClick={() => remote.retry()}>
      {state.message || (confirmed ? "房间已确认" : "房间同步中")}
    </button>
  );
}
async function prepare() {
  Object.assign(window, { lab: view });
  await client.ready;
  if (room && target?.blocked) await access.check();
  const types = await prepareBuiltinWhiteboardTypes();
  const ink = await inkExtension(
    settings,
    reader,
    id => compatibility.unavailable(id),
    value => {
      api = value;
    },
    () => writer,
    report
  );
  if (!client.pageId) throw Error("缺少验证白板页");
  const compatibility: ReturnType<typeof watchCompatibility> = watchCompatibility(
    client.model,
    ink.catalog,
    reader,
    types.types
  );
  const binding = createWhiteboardBinding(client.model, {
    pageId: client.pageId,
    types: types.types,
    readHandwrite:
      reader === "current"
        ? node => (compatibility.unavailable(node.id) ? undefined : projectFixed(node))
        : undefined,
    preparedContracts: types.prepared,
    catalog: ink.catalog,
    canWrite: () =>
      access.getSnapshot() === "ready" &&
      !compatibility.getSnapshot() &&
      !client.getSnapshot().frozen &&
      !client.isDisposed,
    coalesceLocalGesture: () => true,
  });
  const scope = JSON.stringify([client.identity, client.pageId, side]);
  const writer: InkWriter = createWriter(
    binding,
    () => api,
    scope,
    params.get("kib") === "32" ? 32 : 48,
    reader
  );
  canInstall = () => !ink.active() && !writer.getSnapshot() && !compatibility.getSnapshot();
  const extensions = [
    ...createStandardWhiteboardExtensions(
      reader === "current" ? { handwriteSurface: ink.handwriteSurface } : {}
    ),
    ...ink.extensions,
  ];
  const remote =
    room && access.getSnapshot() === "ready" && !params.has("manual") ? access.connect() : null;
  if (remote) window.addEventListener("pagehide", () => remote.dispose(), { once: true });
  Object.assign(view, {
    binding,
    writer,
    compatibility,
    acceptsHistory: (reader: Reader, state: number[]) =>
      acceptsHistory(ink.catalog, reader, state, types.types),
    access,
    report,
    getApi: () => api,
    async pauseLibrary() {
      if (!primary || !canInstall()) throw Error("请先在各在线端打开可编辑原板并处理未完成手势");
      access.pause();
      await client.flush();
    },
  });
  if (params.has("dense")) Object.assign(view, await import("./dense.mjs"));
  return { binding, extensions, remote, writer, compatibility };
}
export function Lab({
  binding,
  extensions,
  remote,
  writer,
  compatibility,
}: Awaited<ReturnType<typeof prepare>>) {
  const pending = useSyncExternalStore(writer.subscribe, writer.getSnapshot);
  const status = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const warning = useSyncExternalStore(compatibility.subscribe, compatibility.getSnapshot);
  const phase = useSyncExternalStore(access.subscribe, access.getSnapshot);
  const readonly = status.frozen || Boolean(warning) || phase !== "ready";
  const [problem, setProblem] = useState("");
  const [working, setWorking] = useState(false);
  const [active, setActive] = useState("");
  const [width, setWidth] = useState(settings.width);
  const [eraserSize, setEraserSize] = useState(settings.eraserSize);
  const erasing = active === "cut" || active === "remove";
  const [selected, setSelected] = useState(0);
  function editSelection(edit: InkEdit) {
    if (pending || readonly || active !== "select") return;
    try {
      applySelection(binding, api, edit);
      setProblem("");
    } catch (error) {
      report(error);
    }
  }
  const [color, setColor] = useState(settings.color);
  const [online, setOnline] = useState(initiallyOnline);
  const [receipt, setReceipt] = useState("");
  function select(kind: Mode | "select", action?: "add" | "subtract") {
    settings.selection =
      kind === "lasso" && action
        ? { action, ids: api.selection.selectedElements.map(node => node.id) }
        : undefined;
    if (kind === "select") api.setActiveTool("tau.select");
    else {
      settings.mode = kind;
      api.setActiveTool(toolId, { kind });
    }
    setActive(kind);
  }
  useEffect(() => {
    const failed = (event: Event) => setProblem((event as CustomEvent<string>).detail);
    errors.addEventListener("problem", failed);
    if (!api) throw Error("未注册白板画笔");
    const selection = () => setSelected(api.selection.selectedElements.length);
    api.on("selection:change", selection);
    selection();
    const off = api.onActiveToolChange(tool =>
      setActive(tool === toolId ? settings.mode : tool.slice(4))
    );
    select(api.readonly ? "select" : "pen");
    return () => {
      off();
      api.off("selection:change", selection);
      errors.removeEventListener("problem", failed);
    };
  }, []);
  useEffect(() => {
    if (!pending?.volatile) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [pending?.volatile]);
  async function action(run: () => Promise<void>) {
    setWorking(true);
    setProblem("");
    setReceipt("");
    try {
      await run();
    } catch (error) {
      setProblem(String(error));
    } finally {
      setWorking(false);
    }
  }
  function navigate(key: string, value: string) {
    return action(async () => {
      if (pending?.volatile) throw Error("请先导出未写入的手势");
      if (phase === "installing") throw Error("白板正在换代，请稍后切换");
      await client.flush();
      if (value) params.set(key, value);
      else params.delete(key);
      location.search = params.toString();
    });
  }
  function sync(rollover = false) {
    return action(async () => {
      if (room) {
        const result = await access.sync(rollover);
        if (!result.requiresRebind) setReceipt(result.requiresSync ? "已接收更新" : "本端已同步");
      } else {
        const revisions = await window.hostInk("sync");
        setReceipt("已对账 · " + revisions.join(" / "));
      }
    });
  }
  function install() {
    return action(async () => {
      if (!canInstall()) throw Error("请先处理未写入的手势或升级读取器");
      remote?.dispose();
      await access.install();
      location.reload();
    });
  }
  return (
    <div
      className="lab"
      data-ready={active || undefined}
      data-readonly={readonly}
      data-phase={phase}
    >
      <header className="lab-bar">
        <strong>Ink Lab · {side}</strong>
        {boards.length > 1 ? (
          <select
            aria-label="白板副本"
            value={params.get("copy") ?? ""}
            disabled={working || pending?.volatile}
            onChange={e => navigate("copy", e.currentTarget.value)}
          >
            {boards.map((item, index) => (
              <option key={item.documentId} value={item.primary ? "" : item.documentId}>
                {item.primary
                  ? shared
                    ? "共享房间"
                    : "个人库"
                  : (shared ? "离线副本 " : "保全副本 ") + index}
              </option>
            ))}
          </select>
        ) : (
          <span>{room ? "共享房间" : "个人库"}</span>
        )}
        <div className="lab-group">
          <button aria-pressed={active === "select"} onClick={() => select("select")}>
            选择
          </button>
          {tools.map(([id, label]) => (
            <button
              disabled={readonly}
              aria-pressed={active === id}
              key={id}
              onClick={() => select(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <select
          aria-label="墨色"
          value={color}
          onChange={e => {
            settings.color = Number(e.currentTarget.value);
            setColor(settings.color);
          }}
        >
          {["墨黑", "陶土", "松绿", "雾蓝", "玫红"].map((name, i) => (
            <option value={i} key={i}>
              {name}
            </option>
          ))}
        </select>
        <label>
          {erasing ? "橡皮直径" : "笔宽"}{" "}
          <input
            type="range"
            aria-label={erasing ? "橡皮直径" : "笔宽"}
            min={erasing ? 4 : 1}
            max={erasing ? 64 : 16}
            value={erasing ? eraserSize : width}
            onChange={e => {
              if (erasing) {
                settings.eraserSize = Number(e.currentTarget.value);
                setEraserSize(settings.eraserSize);
                return;
              }
              settings.width = Number(e.currentTarget.value);
              setWidth(settings.width);
            }}
          />{" "}
          {erasing ? eraserSize : width}
        </label>
        <button disabled={readonly || !binding.canUndo()} onClick={() => binding.undo()}>
          撤销
        </button>
        <button disabled={readonly || !binding.canRedo()} onClick={() => binding.redo()}>
          重做
        </button>
      </header>
      {room && phase !== "ready" && (
        <aside className="lab-bar" role="alert">
          <strong>{phase === "rejected" ? "房间拒绝了分支" : "房间已换代"}</strong>
          <span>
            {phase === "revoked"
              ? "访问权限已撤销，原稿只读，未发送的笔迹留在本机"
              : phase === "rejected"
                ? "已停写，保留本地原稿"
                : "旧视图已停写，未同步的修改将另存为离线副本"}
          </span>
          {phase === "revoked" && (
            <button
              disabled={working || !!pending || !!warning}
              onClick={() =>
                action(async () => {
                  const id = await access.detach();
                  params.set("copy", id);
                  location.search = params.toString();
                })
              }
            >
              另存本机稿
            </button>
          )}
          {phase === "epoch" && (
            <button
              className="lab-sync"
              disabled={working || !!pending || !!warning}
              onClick={install}
            >
              接入新代
            </button>
          )}
        </aside>
      )}
      {warning && (
        <aside className="lab-bar" role="alert">
          <strong>只读</strong>
          <span>{warning}，原始数据已保留。</span>
          {reader !== "current" && (
            <button className="lab-sync" onClick={() => navigate("reader", "current")}>
              用当前版打开
            </button>
          )}
        </aside>
      )}
      {pending && (
        <aside className="lab-bar" role="alert">
          <strong>手势未写入</strong>
          <span>{pending.volatile ? "仅保留在内存，请立即导出" : "本标签页已暂存"}</span>
          <output>{pending.message}</output>
          <button onClick={writer.download}>导出原始输入</button>
          <button onClick={writer.discard}>放弃</button>
          <button className="lab-sync" disabled={readonly} onClick={writer.retry}>
            重试写入
          </button>
        </aside>
      )}
      <main className="lab-board">
        {active === "lasso" && settings.selection && (
          <div className="lab-bar lab-selection" role="status">
            <span>
              已选 {settings.selection.ids.length} 笔 · 点按或圈画
              {settings.selection.action === "add" ? "加选" : "减选"}
            </span>
            <button
              onClick={() => {
                const prior = settings.selection;
                select("select");
                if (prior) api.select(prior.ids.filter(id => api.getElement(id)));
              }}
            >
              返回选区
            </button>
          </div>
        )}
        <Whiteboard
          document={binding}
          extensions={extensions}
          initData={[]}
          readonly={readonly}
          showToolbar={false}
          showSidebar={false}
          showAttributeSetter={false}
          initViewPort={{ minX: 0, minY: 0, width: 1000, height: 700, zoom: 1 }}
          onExtensionError={event => console.error("扩展装配失败", event)}
        />
        {active === "select" && selected > 0 && !readonly && !pending && (
          <div className="lab-bar lab-selection" role="group" aria-label="编辑选中笔迹">
            <span>已选 {selected} 项</span>
            <button onClick={() => select("lasso", "add")}>加选</button>
            <button onClick={() => select("lasso", "subtract")}>减选</button>
            <button onClick={() => editSelection({ color })}>应用墨色</button>
            <button onClick={() => editSelection({ width })}>应用笔宽</button>
            <button onClick={() => editSelection({ opacity: 0.5 })}>半透明</button>
            <button onClick={() => editSelection({ opacity: 1 })}>不透明</button>
            <button onClick={() => editSelection("restore")}>恢复切口</button>
          </div>
        )}
      </main>
      <footer className="lab-bar">
        <span role="status">
          {status.phase === "saved"
            ? "临时库已保存"
            : status.phase === "error"
              ? "保存失败"
              : "保存中"}{" "}
          · 修订 {status.revision}
        </span>
        {status.phase === "error" && (
          <button onClick={() => void client.flush().catch(report)}>重试保存</button>
        )}
        <select
          aria-label="笔迹读取器"
          value={reader}
          disabled={working || pending?.volatile}
          onChange={e => navigate("reader", e.currentTarget.value)}
        >
          {Object.entries(readers).map(([id, title]) => (
            <option value={id} key={id}>
              {title}
            </option>
          ))}
        </select>
        <span>中键平移 · 退出清理试写</span>
        <output>{problem || status.error || receipt}</output>
        {canDisconnect && primary && (
          <button
            disabled={working}
            aria-pressed={!online}
            onClick={() =>
              action(async () => {
                setOnline(await window.hostInk("online", !online));
              })
            }
          >
            {online ? "转为离线" : "重新联网"}
          </button>
        )}
        {room && phase === "ready" && (
          <button
            disabled={working || pending?.volatile}
            onClick={() => navigate("manual", remote ? "1" : "")}
          >
            {remote ? "转为离线" : "自动收发"}
          </button>
        )}
        {!shared && primary && params.has("manual") && side === "甲" && (
          <button
            disabled={working || readonly || !!pending}
            onClick={() => action(() => window.hostInk("advanceLibrary"))}
          >
            演练换代
          </button>
        )}
        {room && !remote && side === "甲" && phase === "ready" && (
          <button
            disabled={working}
            onClick={() =>
              action(async () => {
                await access.remove(1);
                setReceipt("已移除乙端");
              })
            }
          >
            移除乙端
          </button>
        )}
        {room && !remote && side === "甲" && phase === "ready" && (
          <button disabled={working || readonly || !!pending} onClick={() => sync(true)}>
            演练换代
          </button>
        )}
        {primary &&
          online &&
          phase === "ready" &&
          (remote ? (
            <RoomStatus remote={remote} />
          ) : (
            <button className="lab-sync" disabled={working} onClick={() => sync()}>
              {working ? "同步中" : room ? "同步此端" : multi ? "同步在线端" : "同步两端"}
            </button>
          ))}
      </footer>
    </div>
  );
}
declare const __INK_WASM__: string;

async function mountWorkspace() {
  Object.assign(window, { lab: view });
  await client.ready;
  const types = await prepareBuiltinWhiteboardTypes();
  const paragraph = await prepareContentContract("tau.paragraph", {
    type: "paragraph",
    kind: "block",
    dataVersion: 1,
  });
  if (!client.pageId) throw Error("缺少白板页");
  const binding = createWhiteboardBinding(client.model, {
    pageId: client.pageId,
    documentId: target?.documentId,
    types: types.types,
    preparedContracts: [...types.prepared, paragraph],
    editorVersions: {
      current: type => (type === "paragraph" ? paragraph : undefined),
      resolve: node =>
        node.tauContract === paragraph.id
          ? {
              access: "edit",
              element: { type: "paragraph", kind: "block", dataVersion: 1, render: () => null },
            }
          : undefined,
    },
    ink: createInkWorkspace(
      new WebAssembly.Module(Uint8Array.from(atob(__INK_WASM__), c => c.charCodeAt(0)))
    ),
    canWrite: () =>
      !client.getSnapshot().frozen &&
      !client.isDisposed &&
      client.getSnapshot().phase !== "error" &&
      !params.has("readonly"),
  });
  Object.assign(view, { binding, getApi: () => binding.board?.extensions?.api });
  const extensions = createStandardWhiteboardExtensions();
  function Workspace() {
    const status = useSyncExternalStore(client.subscribe, client.getSnapshot);
    return (
      <div className="bg-surface h-full" data-ready="workspace">
        <Whiteboard
          document={binding}
          extensions={extensions}
          initData={[]}
          readonly={params.has("readonly") || status.frozen || status.phase === "error"}
          showSidebar={false}
          initViewPort={{ minX: 0, minY: 0, width: 1000, height: 700, zoom: 1 }}
        />
      </div>
    );
  }
  root.render(
    <DndProvider backend={HTML5Backend}>
      <UiProvider className="h-full">
        <Workspace />
      </UiProvider>
    </DndProvider>
  );
}
async function mount() {
  if (params.has("workspace")) return mountWorkspace();
  const props = await prepare();
  document.title = "Ink Lab · " + (room ? "共享" : "个人") + " · " + side;
  root.render(
    <DndProvider backend={HTML5Backend}>
      <UiProvider className="h-full">
        <Lab {...props} />
      </UiProvider>
    </DndProvider>
  );
}
void mount().catch(error => {
  console.error(String(error));
  root.render(<p role="alert">{String(error)}</p>);
});
