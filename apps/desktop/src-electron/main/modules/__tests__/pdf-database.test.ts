// @vitest-environment node
import Database from "better-sqlite3";
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import schema from "@tau/db-schema/schema/main.sql?raw";
import type { Pdf, PdfImportResult, PdfCopyRequest, PdfCopyResult } from "@/types";

const host = vi.hoisted(() => ({
  root: "",
  closed: false,
  writing: undefined as { dir: string; after: () => Promise<void> } | undefined,
  saveDialog: vi.fn<() => Promise<{ canceled: boolean; filePath: string }>>(),
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  messages: [[], []] as { channel: string; databaseName: string }[][],
}));
vi.mock("../../utils/PathUtil", () => ({
  default: { getAppDir: () => host.root, getHomeDir: () => host.root },
}));
// 保留真实落盘、关闭和最终发布，只在文件写入边界注入并发事件。
vi.mock("node:fs/promises", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    open: async (...args: Parameters<typeof fs.open>) => {
      const file = await fs.open(...args);
      const writing = host.writing;
      if (writing && typeof args[0] === "string" && dirname(args[0]) === writing.dir) {
        const write = file.writeFile.bind(file);
        file.writeFile = async (...values) => {
          await write(...values);
          await writing.after();
        };
      }
      return file;
    },
  };
});
vi.mock("electron", () => ({
  dialog: { showSaveDialog: host.saveDialog },
  app: {
    getPath: () => host.root,
    getVersion: () => "test",
    getAppPath: () => host.root,
    isPackaged: false,
    on: vi.fn(),
    whenReady: async () => undefined,
  },
  BrowserWindow: {
    getAllWindows: () =>
      host.messages.map(messages => ({
        isDestroyed: () => false,
        webContents: {
          send: (channel: string, payload: { databaseName: string }) =>
            messages.push({ channel, databaseName: payload.databaseName }),
        },
      })),
    getFocusedWindow: () => null,
    fromWebContents: (sender: { id: number }) => ({
      id: sender.id,
      isDestroyed: () => host.closed,
      webContents: sender,
    }),
  },
  ipcMain: {
    handle: (name: string, handler: (...args: unknown[]) => unknown) =>
      host.handlers.set(name, handler),
    on: vi.fn(),
  },
  protocol: {},
  shell: {},
  nativeTheme: {},
  session: {},
}));

let database: (typeof import("../database"))["default"];
let a: Database.Database;
let b: Database.Database;
const input = {
  tags: ["课程"],
  isLocal: true,
  category: "",
  fileName: "paper.pdf",
  filePath: "/tmp/paper.pdf",
  remoteUrl: "",
  contentHash: "same-content",
};
const invoke = async (channel: string, ...args: unknown[]) => {
  const handler = host.handlers.get(channel);
  if (!handler) throw new Error(`未注册 ${channel}`);
  return await handler({ sender: { id: 1, isDestroyed: () => host.closed } }, ...args, {
    toolDatabaseName: "A.db",
    toolDatabaseConnection: database.commandConnection("A.db").connectionId,
  });
};

beforeAll(async () => {
  host.root = mkdtempSync(join(tmpdir(), "pdf-database-"));
  database = (await import("../database")).default;
  await database.init();
}, 60_000);
beforeEach(async () => {
  a = new Database(join(host.root, "A.db"));
  b = new Database(join(host.root, "B.db"));
  a.exec(schema);
  b.exec(schema);
  const { libraryRegistry } = await import("../../services/library-storage/host");
  await libraryRegistry.registerLegacy(["A.db", "B.db"]);
  database.databases.set("A.db", a);
  database.databases.set("B.db", b);
  database.windowToDatabase.set(1, "B.db");
  host.messages = [[], []];
});
afterEach(() => {
  a.close();
  b.close();
  database.databases.clear();
  database.windowToDatabase.clear();
  for (const name of ["A.db", "B.db"]) rmSync(join(host.root, name), { force: true });
});
afterAll(() => rmSync(host.root, { recursive: true, force: true }));

it("删除准备期间加入的阅读器即使已关窗，也要让原书重新确认，其他库不受影响", async () => {
  const { holdPdfInkReaders } = await import("../pdf-ink-lifecycle");
  const pdf = (await invoke("create-pdf", input)) as Pdf;
  const connection = database.commandConnection("A.db");
  const hold = await holdPdfInkReaders(connection, pdf.id);
  const other = await holdPdfInkReaders(database.commandConnection("B.db"), pdf.id);
  const sender = Object.assign(new EventEmitter(), {
    id: 3,
    mainFrame: {},
    isDestroyed: () => false,
  });
  database.windowToDatabase.set(sender.id, "A.db");
  try {
    const activity = host.handlers.get("pdf:ink-activity");
    if (!activity) throw new Error("未注册阅读器会话");
    await activity(
      { sender, senderFrame: sender.mainFrame },
      { kind: "start", reader: randomUUID(), pdfId: pdf.id },
      { toolDatabaseName: "A.db", toolDatabaseConnection: connection.connectionId }
    );
    // 本机草稿可能已经落地，主库摘要还没有变化。
    sender.emit("destroyed");
    expect(() => hold.check()).toThrow("PDF_INK_PENDING");
    expect(() => other.check()).not.toThrow();
  } finally {
    hold.release();
    other.release();
  }
});

it("并发导入的最终裁决在绑定库内合并为一份 PDF，另一个库保持为空", async () => {
  const results = (await Promise.all([
    invoke("pdf:import", input),
    invoke("pdf:import", { ...input, tags: ["论文"], filePath: "/tmp/copy.pdf" }),
  ])) as PdfImportResult[];
  expect(results.map(result => result.created)).toEqual([true, false]);
  expect(results[1].pdf).toMatchObject({
    id: results[0].pdf.id,
    tags: ["课程", "论文"],
    updateTime: results[0].pdf.updateTime,
  });
  expect(a.prepare("SELECT id FROM pdfs").all()).toEqual([{ id: results[0].pdf.id }]);
  expect(b.prepare("SELECT id FROM pdfs").all()).toEqual([]);
});

it("自动打开、补页数和读到末页均通知全部窗口，保持文件版本不变", async () => {
  const pdf = (await invoke("create-pdf", input)) as Pdf;
  for (const [channel, args] of [
    ["pdf:record-open", [pdf.id]],
    [
      "pdf:save-thumbnail",
      [
        pdf.id,
        Uint8Array.of(1),
        2,
        { filePath: pdf.filePath, isLocal: pdf.isLocal, remoteUrl: pdf.remoteUrl },
      ],
    ],
    ["pdf:record-page", [pdf.id, 2]],
  ] as const) {
    host.messages = [[], []];
    await invoke(channel, ...args);
    for (const messages of host.messages)
      expect(messages).toEqual([{ channel: "pdf:changed", databaseName: "A.db" }]);
  }
  expect(
    a
      .prepare("SELECT reading_status, page_count, last_page, update_time FROM pdfs WHERE id=?")
      .get(pdf.id)
  ).toEqual({ reading_status: "done", page_count: 2, last_page: 2, update_time: pdf.updateTime });
});

async function copyFixture() {
  database.windowToDatabase.set(1, "A.db");
  const dir = mkdtempSync(join(host.root, "copy-"));
  const source = join(dir, "source.pdf");
  const target = join(dir, "existing.pdf");
  const fixture = readFileSync(
    join(__dirname, "../../../../../mobile/validation/ink/fixtures/worksheet.pdf")
  );
  const bytes = Buffer.concat([fixture, Buffer.from("\n% source A\n")]);
  const previous = Buffer.from("previous export");
  writeFileSync(source, bytes);
  writeFileSync(target, previous);
  const pdf = (await invoke("create-pdf", {
    ...input,
    filePath: source,
    fileName: "source.pdf",
    contentHash: createHash("sha256").update(bytes).digest("hex"),
  })) as Pdf;
  const request: PdfCopyRequest = {
    requestId: randomUUID(),
    original: pdf,
    resolvedPath: source,
    defaultFileName: "copy.pdf",
    data: Uint8Array.from(Buffer.concat([bytes, Buffer.from("\n% new export\n")])),
  };
  host.saveDialog.mockResolvedValue({ canceled: false, filePath: target });
  return { dir, source, target, bytes, previous, request };
}

it("窗口和绑定库均有效时，确认保存的 PDF 只替换目标副本", async () => {
  const { source, target, bytes, request } = await copyFixture();
  expect(await invoke("pdf:save-copy", request)).toMatchObject({
    canceled: false,
    filePath: target,
  });
  expect(readFileSync(target)).toEqual(Buffer.from(request.data));
  expect(readFileSync(source)).toEqual(bytes);
});

it("主库写前准备尚未完成就离开阅读器，取消不会被尚未发布的导出错过", async () => {
  const { request, target, previous } = await copyFixture();
  const managed = await import("../database-replication/managed");
  let release!: () => void;
  const waiting = new Promise<void>(resolve => {
    release = resolve;
  });
  const gate = vi.spyOn(managed, "prepareReplicaWrite").mockReturnValue(waiting);
  const current = () =>
    a.prepare("SELECT last_page FROM pdfs WHERE id=?").pluck().get(request.original.id);
  const update = invoke("pdf:record-page", request.original.id, 2);
  const copy = invoke("pdf:save-copy", request).then(
    result => (result as PdfCopyResult).canceled,
    () => true
  );
  try {
    await invoke("pdf:cancel-copy", request.requestId);
    expect(current()).not.toBe(2);
  } finally {
    release();
    gate.mockRestore();
  }
  await update;
  expect(current()).toBe(2);
  expect(await copy).toBe(true);
  expect(readFileSync(target)).toEqual(previous);
});

it("从备用件打开时仍保护空缺的登记路径、恢复的登记原件及其链接", async () => {
  const { dir, source, target, bytes, request } = await copyFixture();
  const opened = join(dir, "backup.pdf");
  renameSync(source, opened);
  const choose = (filePath: string) => {
    host.saveDialog.mockResolvedValueOnce({ canceled: false, filePath });
    return invoke("pdf:save-copy", { ...request, requestId: randomUUID(), resolvedPath: opened });
  };
  expect(await choose(target)).toMatchObject({ canceled: false, filePath: target });
  expect(readFileSync(target)).toEqual(Buffer.from(request.data));
  expect(await choose(source)).toMatchObject({ canceled: true });
  expect(existsSync(source)).toBe(false);
  writeFileSync(source, bytes);
  const alias = join(dir, "linked.pdf");
  linkSync(source, alias);
  for (const path of [opened, source, alias]) {
    expect(await choose(path)).toMatchObject({ canceled: true });
    expect(readFileSync(path)).toEqual(bytes);
  }
  expect(await choose(target)).toMatchObject({ canceled: false, filePath: target });
});

it.each([
  ["选择目标", "切到另一库"],
  ["选择目标", "关闭窗口"],
  ["选择目标", "同路径换件"],
  ["写完临时文件", "关闭窗口"],
  ["写完临时文件", "离开阅读器"],
  ["写完临时文件", "切到另一库"],
  ["写完临时文件", "替换原连接"],
  ["写完临时文件", "同路径换件"],
])("导出 PDF 在%s时%s，保留原件和已有目标并清理临时文件", async (phase, change) => {
  const { dir, source, target, bytes, previous, request } = await copyFixture();
  let reached = false;
  let original = bytes;
  let replacement: Database.Database | undefined;
  const invalidate = async () => {
    if (change === "离开阅读器") {
      await invoke("pdf:cancel-copy", request.requestId);
    } else if (change === "关闭窗口") {
      host.closed = true;
      database.windowToDatabase.delete(1);
    } else if (change === "切到另一库") {
      database.windowToDatabase.set(1, "B.db");
    } else if (change === "替换原连接") {
      replacement = new Database(join(host.root, "A.db"));
      database.databases.set("A.db", replacement);
    } else {
      // 换成同名同长度的新文件，大小本身不能证明原件未变。
      original = Buffer.from(bytes);
      original[original.length - 2] = "B".charCodeAt(0);
      writeFileSync(source, original);
    }
    reached = true;
  };
  if (phase === "选择目标") {
    host.saveDialog.mockImplementationOnce(async () => {
      await invalidate();
      return { canceled: false, filePath: target };
    });
  } else {
    host.writing = { dir, after: invalidate };
  }
  try {
    const aborted = await invoke("pdf:save-copy", request).then(
      result => (result as PdfCopyResult).canceled,
      () => true
    );
    expect(reached).toBe(true);
    expect(readFileSync(source)).toEqual(original);
    expect(readdirSync(dir).sort()).toEqual(["existing.pdf", "source.pdf"]);
    expect({ aborted, previousIntact: readFileSync(target).equals(previous) }).toEqual({
      aborted: true,
      previousIntact: true,
    });
  } finally {
    host.writing = undefined;
    host.closed = false;
    replacement?.close();
  }
});
