import { afterEach, expect, it, vi } from "vitest";
import { naturalBrush } from "@tau/ink";
import {
  encodePoints,
  readOperation,
  type PdfInkData,
  type PdfInkEdit,
  type PdfInkErasure,
  type PdfInkOperation,
  type PdfInkPage,
  type PdfInkSource,
  type PdfInkStorage,
  type PdfInkStroke,
} from "../contract";
import { PdfInkSession } from "../session";

const scope = { library: "library-one", generation: "initial" };
const book: PdfInkSource = {
  pdfId: 6,
  createdAt: 101,
  sourceId: "course",
  filePath: "paper.pdf",
  isLocal: true,
  remoteUrl: "",
  revision: "a".repeat(64),
  pageCount: 12,
};

function stroke(id: string): PdfInkStroke {
  const data: PdfInkData = {
    version: 1,
    color: "#112233",
    opacity: 1,
    width: 612,
    height: 792,
    tool: "pen",
    brush: naturalBrush(4),
    samples: encodePoints(new Float32Array([20, 50, 0.7, 0, 60, 50, 0.25, 18])),
  };
  return { id, createdAt: 123, ink: JSON.stringify(data), dx: 0, dy: 0, placement: id };
}

function write(id: string): PdfInkEdit {
  const { createdAt, ink } = stroke(id);
  return { kind: "add", stroke: { id, createdAt, ink } };
}

function cut(id: string, x: number): PdfInkErasure {
  return {
    id,
    strokeId: "a",
    mask: JSON.stringify({
      version: 1,
      points: encodePoints(new Float32Array([x, 40, x, 60])),
      radius: 2,
    }),
  };
}

function page(strokes: PdfInkStroke[] = [], erasures: PdfInkErasure[] = []): PdfInkPage {
  return { pageIndex: 6, strokes, erasures };
}

function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

const ignore = () => undefined;
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanups.splice(0).reverse()) stop();
  vi.useRealTimers();
});

// 测试控制外部快照到达的顺序。所有编辑、重放和历史变换均由真实会话完成。
function library(initial: PdfInkPage) {
  const readers = new Set<() => void>();
  let current = initial;
  const attempts: string[] = [];
  const storage: PdfInkStorage = {
    read: async index =>
      index === current.pageIndex ? structuredClone(current) : { ...page(), pageIndex: index },
    pending: async () => [],
    stage: async () => undefined,
    commit: async packet => {
      attempts.push(packet);
      return "saved";
    },
    subscribe: notify => {
      readers.add(notify);
      return () => readers.delete(notify);
    },
  };
  return {
    storage,
    attempts,
    latest(): PdfInkOperation {
      return readOperation(attempts[attempts.length - 1], book);
    },
    receive(next: PdfInkPage) {
      current = next;
      readers.forEach(notify => notify());
    },
    async open(source = book, context = scope) {
      const session = new PdfInkSession(source, storage, context);
      cleanups.push(session.connect(), session.watchPage(6, ignore));
      await vi.waitFor(() => {
        expect(session.getSnapshot().ready).toBe(true);
        expect(session.page(6)).toEqual(current);
      });
      return session;
    },
  };
}

it("本机已落地但回执丢失时，不重复移动也不提前写入历史", async () => {
  const db = library(page([stroke("a")]));
  const reply = deferred<void>();
  const next = { dx: 12, dy: -5, placement: "moved" };
  const persisted = new Set<string>();
  db.storage.commit = async packet => {
    const op = readOperation(packet, book);
    db.attempts.push(packet);
    if (persisted.size === 0) {
      persisted.add(op.id);
      db.receive(page([{ ...stroke("a"), ...next }]));
      await reply.promise;
      throw new Error("lost receipt");
    }
    return "saved";
  };
  const session = await db.open();
  session.submit(6, { kind: "move", moves: [{ strokeId: "a", expected: "a", ...next }] });
  await vi.waitFor(() => expect(persisted.size).toBe(1));
  expect(session.getSnapshot().canUndo).toBe(false);
  reply.resolve();
  expect(await session.flush()).toBe(false);
  expect(session.getSnapshot()).toMatchObject({ issue: "save", canUndo: false });
  expect(session.submit(6, write("blocked"))).toBe(false);
  expect(await session.retry()).toBe(true);
  expect(new Set(db.attempts)).toEqual(new Set([db.attempts[0]]));
  expect(session.page(6)?.strokes).toMatchObject([next]);
  expect(session.getSnapshot()).toMatchObject({ issue: null, canUndo: true });
  expect(await session.undo()).toBe(true);
  expect(db.latest().edit).toMatchObject({
    kind: "move",
    moves: [{ strokeId: "a", expected: "moved", dx: 0, dy: 0 }],
  });
  expect(session.getSnapshot().canUndo).toBe(false);
});

it("重读同页的异地新增时保留未确认笔，另一阅读器不能撤销收到的笔", async () => {
  const db = library(page());
  const reply = deferred<void>();
  db.storage.commit = async packet => {
    db.attempts.push(packet);
    await reply.promise;
    return "saved";
  };
  const session = await db.open();
  const reader = await db.open();
  session.submit(6, write("local"));
  db.receive(page([stroke("remote")]));
  await vi.waitFor(() => expect(reader.page(6)?.strokes.map(s => s.id)).toEqual(["remote"]));
  expect(reader.getSnapshot().canUndo).toBe(false);
  expect(session.page(6)?.strokes.some(s => s.id === "local")).toBe(true);
  reply.resolve();
  expect(await session.flush()).toBe(true);
  db.receive(page([stroke("local"), stroke("remote")]));
  await vi.waitFor(() => {
    expect(
      session
        .page(6)
        ?.strokes.map(s => s.id)
        .sort()
    ).toEqual(["local", "remote"]);
    expect(
      reader
        .page(6)
        ?.strokes.map(s => s.id)
        .sort()
    ).toEqual(["local", "remote"]);
  });
  expect(reader.getSnapshot().canUndo).toBe(false);
  expect(session.getSnapshot().canUndo).toBe(true);
});

it("撤销新增只隐藏原笔，重做时仍保留另一设备的切口和位移", async () => {
  const db = library(page());
  const session = await db.open();
  session.submit(6, write("a"));
  expect(await session.flush()).toBe(true);
  const moved = { ...stroke("a"), dx: 12, dy: 9, placement: "theirs" };
  const peer = cut("peer", 28);
  db.receive(page([moved], [peer]));
  await vi.waitFor(() => expect(session.page(6)?.erasures).toEqual([peer]));
  expect(await session.undo()).toBe(true);
  const undo = db.latest().edit;
  if (undo.kind !== "erase") throw new Error("撤销新增必须让原笔仍可寻址");
  expect(undo.erasures).toMatchObject([{ strokeId: "a", mask: null }]);
  const hidden = undo.erasures[0];
  expect(await session.redo()).toBe(true);
  expect(db.latest().edit).toEqual({
    kind: "restore",
    targets: [{ id: hidden.id, strokeId: "a" }],
  });
  expect(session.page(6)).toEqual(page([moved], [peer]));
});

it("两端同时整擦，撤销只释放自己的隐藏，重做使用新身份", async () => {
  const db = library(page([stroke("a")]));
  const session = await db.open();
  const mine = { id: "mine", strokeId: "a", mask: null };
  const theirs = { ...mine, id: "other" };
  session.submit(6, { kind: "erase", erasures: [mine] });
  expect(await session.flush()).toBe(true);
  db.receive(page([stroke("a")], [mine, theirs]));
  await vi.waitFor(() => expect(session.page(6)?.erasures).toContainEqual(theirs));
  expect(await session.undo()).toBe(true);
  expect(session.page(6)?.erasures).toEqual([theirs]);
  expect(await session.redo()).toBe(true);
  const redo = db.latest().edit;
  if (redo.kind !== "erase") throw new Error("整笔重做不可覆盖已有擦除");
  expect(redo.erasures).toMatchObject([{ strokeId: "a", mask: null }]);
  expect([mine.id, theirs.id]).not.toContain(redo.erasures[0].id);
  expect(await session.undo()).toBe(true);
  expect(session.page(6)?.erasures).toEqual([theirs]);
});

it("同页局擦后套索移动，逐次撤销只回退本人的移动和切口", async () => {
  const peer = cut("peer", 24);
  const mine = cut("mine", 42);
  const db = library(page([stroke("a")], [peer]));
  const session = await db.open();
  session.submit(6, { kind: "erase", erasures: [mine] });
  expect(await session.flush()).toBe(true);
  session.submit(6, {
    kind: "move",
    moves: [{ strokeId: "a", expected: "a", dx: -8, dy: 31, placement: "m" }],
  });
  expect(await session.flush()).toBe(true);
  expect(session.page(6)?.erasures).toEqual(expect.arrayContaining([mine, peer]));
  expect(await session.undo()).toBe(true);
  expect(session.page(6)?.strokes).toMatchObject([{ id: "a", dx: 0, dy: 0 }]);
  expect(session.page(6)?.erasures).toEqual(expect.arrayContaining([mine, peer]));
  expect(await session.undo()).toBe(true);
  expect(session.page(6)?.erasures).toEqual([peer]);
  expect(session.getSnapshot().canUndo).toBe(false);
});

it("缩放旋转与平移交错时，逐次撤销重做应还原两种放置状态并保留原切口", async () => {
  const a = { ...stroke("a"), placement: "first", dx: 8, dy: 12, transform: null };
  const b = { ...stroke("b"), transform: null };
  const peer = cut("peer", 24);
  const initial = page([a, b], [peer]);
  const db = library(initial);
  const session = await db.open();
  const turn = (tx: number) =>
    JSON.stringify({ version: 1, id: "pair", scale: 2, rotation: 90, tx, ty: 5 });
  const rotated = page(
    [
      { ...a, transform: turn(112) },
      { ...b, transform: turn(80) },
    ],
    [peer]
  );
  const moved = { ...rotated.strokes[0], placement: "slide", dx: 10, dy: 30 };
  expect(
    session.submit(6, {
      kind: "transform",
      transforms: [
        { strokeId: "a", expected: "first", expectedTransform: null, transform: turn(112) },
        { strokeId: "b", expected: "b", expectedTransform: null, transform: turn(80) },
      ],
    })
  ).toBe(true);
  expect(await session.flush()).toBe(true);
  expect(session.page(6)).toEqual(rotated);
  expect(
    session.submit(6, {
      kind: "move",
      moves: [
        {
          strokeId: "a",
          expected: "first",
          expectedTransform: "pair",
          placement: "slide",
          dx: 10,
          dy: 30,
        },
      ],
    })
  ).toBe(true);
  expect(await session.flush()).toBe(true);
  expect(session.page(6)?.strokes[0]).toEqual(moved);
  expect(await session.undo()).toBe(true);
  expect(session.page(6)).toEqual(rotated);
  expect(await session.undo()).toBe(true);
  expect(session.page(6)).toEqual(initial);
  expect(await session.redo()).toBe(true);
  expect(session.page(6)).toEqual(rotated);
  expect(await session.redo()).toBe(true);
  expect(session.page(6)?.strokes[0]).toEqual(moved);
});

it.each(["连移后局擦", "重试后迟到收笔", "旋转后移动再局擦"])(
  "整组套索被拒，%s都不能把预览切口画到原位置",
  async scenario => {
    const lines = [stroke("a"), stroke("b")];
    const db = library(page(lines));
    const first = deferred<void>();
    const later = deferred<void>();
    db.storage.commit = async packet => {
      db.attempts.push(packet);
      await (db.attempts.length === 1 ? first : later).promise;
      return "conflict";
    };
    const session = await db.open();
    const rotated = scenario === "旋转后移动再局擦";
    session.submit(
      6,
      rotated
        ? {
            kind: "transform",
            transforms: lines.map(({ id }) => ({
              strokeId: id,
              expected: id,
              expectedTransform: null,
              transform: JSON.stringify({
                version: 1,
                id: "turn",
                scale: 2,
                rotation: 90,
                tx: 120,
                ty: 0,
              }),
            })),
          }
        : {
            kind: "move",
            moves: lines.map(({ id }) => ({
              strokeId: id,
              expected: id,
              placement: "group",
              dx: 50,
              dy: 0,
            })),
          }
    );
    if (scenario !== "重试后迟到收笔") {
      session.submit(6, {
        kind: "move",
        moves: [
          {
            strokeId: "a",
            expected: rotated ? "a" : "group",
            expectedTransform: rotated ? "turn" : null,
            placement: "again",
            dx: 80,
            dy: 0,
          },
        ],
      });
    }
    expect(session.page(6)?.strokes[0].dx).toBe(scenario === "重试后迟到收笔" ? 50 : 80);
    const contact = session.capture(6);
    if (!contact) throw Error("预览位置应能起笔");
    const gesture: PdfInkEdit = { kind: "erase", erasures: [cut("local", 42)] };
    if (scenario !== "重试后迟到收笔") contact(gesture);
    const remote = page(lines, [{ id: "peer", strokeId: "b", mask: null }]);
    db.receive(remote);
    first.resolve();
    await vi.waitFor(() => expect(session.getSnapshot().issue).toBe("conflict"));
    if (scenario === "重试后迟到收笔") {
      expect(await session.retry()).toBe(true);
      contact(gesture);
    }
    const during = session.page(6);
    later.resolve();
    await session.flush();
    expect(during).toEqual(remote);
    expect(session.page(6)).toEqual(remote);
    const ops = db.attempts.map(packet => readOperation(packet, book));
    const lastMove = ops.filter(op => op.edit.kind === "move").at(-1);
    const erase = ops.find(op => op.edit.kind === "erase");
    if (rotated) expect(lastMove?.requires).toContain(ops[0].id);
    expect(erase?.requires).toContain(lastMove?.id);
  }
);

it("撤销已被异地移动替代的动作，重试后仍可撤销更早的本机原笔", async () => {
  const db = library(page());
  const session = await db.open();
  expect(session.submit(6, write("a"))).toBe(true);
  expect(await session.flush()).toBe(true);
  expect(
    session.submit(6, {
      kind: "move",
      moves: [{ strokeId: "a", expected: "a", placement: "local", dx: 20, dy: 15 }],
    })
  ).toBe(true);
  expect(await session.flush()).toBe(true);
  const remote = page([{ ...stroke("a"), placement: "remote", dx: 50, dy: 30 }]);
  db.receive(remote);
  await vi.waitFor(() => expect(session.page(6)).toEqual(remote));
  db.storage.commit = async packet => {
    db.attempts.push(packet);
    return readOperation(packet, book).edit.kind === "move" ? "conflict" : "saved";
  };
  expect(await session.undo()).toBe(false);
  expect(session.getSnapshot().issue).toBe("conflict");
  expect(await session.retry()).toBe(true);
  expect(session.page(6)).toEqual(remote);
  expect(await session.undo()).toBe(true);
  expect(db.latest().edit).toMatchObject({
    kind: "erase",
    erasures: [{ strokeId: "a", mask: null }],
  });
  expect(session.page(6)?.strokes).toEqual(remote.strokes);
  expect(session.getSnapshot().canUndo).toBe(false);
});

it("批量移动遇到同坐标新版本后拒绝整组，不把拒绝项加入历史", async () => {
  const db = library(page([stroke("a"), stroke("b")]));
  const session = await db.open();
  const remote = page([stroke("a"), { ...stroke("b"), placement: "roundtrip" }]);
  db.storage.commit = async () => {
    db.receive(remote);
    return "conflict";
  };
  session.submit(6, {
    kind: "move",
    moves: ["a", "b"].map(strokeId => ({
      strokeId,
      expected: strokeId,
      dx: 10,
      dy: 8,
      placement: "both",
    })),
  });
  await session.flush();
  await vi.waitFor(() => expect(session.page(6)).toEqual(remote));
  expect(session.getSnapshot().canUndo).toBe(false);
});

it("卸载页后重新订阅，旧页面请求即使最后到达也不能覆盖恢复的页或污染邻页", async () => {
  vi.useFakeTimers();
  const db = library(page([stroke("old")]));
  const session = await db.open();
  const read = db.storage.read;
  const blocked = deferred<PdfInkPage>();
  db.storage.read = () => blocked.promise;
  db.receive(page([stroke("old")]));
  await vi.runAllTimersAsync();
  cleanups.splice(0).forEach(stop => stop());
  const current = page([stroke("latest")]);
  db.storage.read = read;
  db.receive(current);
  cleanups.push(session.connect(), session.watchPage(6, ignore), session.watchPage(7, ignore));
  await vi.runAllTimersAsync();
  blocked.resolve(page([stroke("old")]));
  await vi.runAllTimersAsync();
  expect(session.page(6)).toEqual(current);
  expect(session.page(7)).toEqual({ ...page(), pageIndex: 7 });
});

it.each([
  ["full", "save"],
  ["PDF_INK_SOURCE_CHANGED", "source"],
])(
  "首笔暂存失败 %s 后，带着后续手势重开，仍按序恢复且不进入其他库、同名恢复库或新原件",
  async (failure, issue) => {
    const db = library(page());
    const first = deferred<void>();
    const waiting = new Set<string>();
    db.storage.pending = async () => [...waiting];
    db.storage.stage = async packet => {
      if (readOperation(packet, book).edit.kind === "add") {
        await first.promise;
        throw new Error(failure);
      }
      waiting.add(packet);
    };
    const session = await db.open();
    const erasure = cut("cut-later", 32);
    expect(session.submit(6, write("a"))).toBe(true);
    expect(session.submit(6, { kind: "erase", erasures: [erasure] })).toBe(true);
    first.resolve();
    expect(await session.flush()).toBe(false);
    const status = session.getSnapshot().issue;
    cleanups.splice(0).forEach(stop => stop());
    const elsewhere = library(page());
    await elsewhere.open(book, { ...scope, library: "library-two" });
    await elsewhere.open(book, { ...scope, generation: "restored" });
    await elsewhere.open({ ...book, revision: "b".repeat(64) });
    expect(elsewhere.attempts).toEqual([]);
    db.storage.stage = async packet => {
      waiting.add(packet);
    };
    const saved: string[] = [];
    db.storage.commit = async packet => {
      const { edit } = readOperation(packet, book);
      if (edit.kind === "erase" && !saved.includes("add")) return "conflict";
      saved.push(edit.kind);
      waiting.delete(packet);
      return "saved";
    };
    const recovered = new PdfInkSession(book, db.storage, scope);
    cleanups.push(recovered.connect(), recovered.watchPage(6, ignore));
    await vi.waitFor(() => expect(saved).toContain("add"));
    expect(await recovered.flush()).toBe(true);
    expect(saved).toEqual(["add", "erase"]);
    expect(recovered.page(6)?.erasures).toEqual([erasure]);
    expect(status).toBe(issue);
  }
);

it.each(["收到异地变更", "移除起笔页"])(
  "重试时首个读取尚未返回就%s，原操作仍能恢复并可继续落笔",
  async event => {
    const db = library(page());
    let persisted = false;
    db.storage.commit = async packet => {
      db.attempts.push(packet);
      if (db.attempts.length === 1) throw new Error("write interrupted");
      persisted = true;
      return "saved";
    };
    const session = new PdfInkSession(book, db.storage, scope);
    const release = session.watchPage(6, ignore);
    cleanups.push(session.connect(), release);
    await vi.waitFor(() => expect(session.getSnapshot().ready).toBe(true));
    expect(session.submit(6, write("a"))).toBe(true);
    expect(await session.flush()).toBe(false);
    const held = deferred<PdfInkPage>();
    const entered = deferred<void>();
    db.storage.read = () => {
      db.storage.read = async () => (persisted ? page([stroke("a")]) : page());
      entered.resolve();
      return held.promise;
    };
    const retry = session.retry();
    await entered.promise;
    if (event === "收到异地变更") db.receive(page());
    else release();
    held.resolve(page());
    await retry;
    const state = session.getSnapshot();
    if (!state.ready || state.issue) {
      expect(state.issue).not.toBeNull();
      await session.retry();
    }
    if (event === "移除起笔页") cleanups.push(session.watchPage(6, ignore));
    await vi.waitFor(() => expect(session.page(6)?.strokes.map(s => s.id)).toEqual(["a"]));
    expect(await session.flush()).toBe(true);
    expect(new Set(db.attempts)).toEqual(new Set([db.attempts[0]]));
    expect(session.submit(6, write("b"))).toBe(true);
    expect(await session.flush()).toBe(true);
  }
);

it("多笔局擦合在一起超过协议上限时取消本次操作，不能把不可重放的包留给下次打开", async () => {
  const lines = Array.from({ length: 64 }, (_, i) => stroke("line-" + i));
  const db = library(page(lines));
  const staged: string[] = [];
  db.storage.stage = async packet => {
    staged.push(packet);
  };
  const session = await db.open();
  // 每条切口单独可读。64 条路径已占满 16 MiB，整次操作还需要身份与页号。
  const mask = JSON.stringify({
    version: 1,
    radius: 4,
    points: encodePoints(new Float32Array(49152)),
  });
  const erasures = lines.map(({ id }) => ({ id: "cut-" + id, strokeId: id, mask }));
  const accepted = session.submit(6, { kind: "erase", erasures });
  await session.flush();
  expect(accepted).toBe(false);
  expect(staged.length).toBe(0);
  expect(session.page(6)?.erasures).toEqual([]);
  expect(session.getSnapshot()).toMatchObject({
    rejected: true,
    ready: true,
    issue: null,
    canUndo: false,
    canRedo: false,
  });
  expect(session.submit(6, write("next"))).toBe(true);
  expect(session.getSnapshot().rejected).toBe(false);
  expect(await session.flush()).toBe(true);
  expect(db.latest().edit).toMatchObject({ kind: "add", stroke: { id: "next" } });
});

it("页面读取发现原件已换，先前发出的待存检查迟到后仍不可续写", async () => {
  const db = library(page());
  const pending = deferred<string[]>();
  db.storage.pending = () => pending.promise;
  db.storage.read = async index => {
    if (index === 6) throw new Error("PDF_INK_SOURCE_CHANGED");
    return { ...page(), pageIndex: index };
  };
  const session = new PdfInkSession(book, db.storage, scope);
  cleanups.push(session.connect(), session.watchPage(6, ignore), session.watchPage(7, ignore));
  await vi.waitFor(() => expect(session.getSnapshot().issue).toBe("source"));
  pending.resolve([]);
  await pending.promise;
  expect(session.submit(7, write("wrong-book"))).toBe(false);
  expect(session.getSnapshot().issue).toBe("source");
});

it("重开时旧页读取慢于待存笔的恢复确认，晚到的空页不能把已保存的点擦掉", async () => {
  const db = library(page());
  const initialRead = deferred<PdfInkPage>();
  const packet = JSON.stringify({ id: "resume", pageIndex: 6, edit: write("restored") });
  db.storage.pending = async () => [packet];
  const committed = deferred<void>();
  db.storage.read = () => initialRead.promise;
  db.storage.commit = async () => {
    db.storage.read = async () => page([stroke("restored")]);
    committed.resolve();
    return "saved";
  };
  const session = new PdfInkSession(book, db.storage, scope);
  cleanups.push(session.connect(), session.watchPage(6, ignore));
  await committed.promise;
  expect(await session.flush()).toBe(true);
  initialRead.resolve(page());
  await vi.waitFor(() => expect(session.page(6)).toEqual(page([stroke("restored")])));
  expect(session.getSnapshot().canUndo).toBe(false);
});

it("原生抬笔迟于切页时，笔迹、撤销和重做都只影响起笔页", async () => {
  const db = library(page());
  const session = new PdfInkSession(book, db.storage, scope);
  cleanups.push(session.connect());
  const releasePage = session.watchPage(6, ignore);
  await vi.waitFor(() => expect(session.page(6)).toEqual(page()));
  const finish = session.capture(6);
  if (!finish) throw new Error("未接管已加载页面");
  releasePage();
  cleanups.push(session.watchPage(7, ignore));
  await vi.waitFor(() => expect(session.page(7)).toEqual({ ...page(), pageIndex: 7 }));
  expect(finish(write("late"))).toBe(true);
  expect(await session.flush()).toBe(true);
  expect(await session.undo()).toBe(true);
  expect(await session.redo()).toBe(true);
  expect(db.attempts.map(packet => readOperation(packet, book).pageIndex)).toEqual([6, 6, 6]);
  expect(session.page(7)).toEqual({ ...page(), pageIndex: 7 });
});

it.each(["save", "undo", "redo"] as const)(
  "%s 等待回执时能起新笔，下一次有效撤销只影响这笔",
  async action => {
    const db = library(page());
    const session = await db.open();
    session.submit(6, write("a"));
    expect(await session.flush()).toBe(true);
    if (action === "redo") expect(await session.undo()).toBe(true);

    const entered = deferred<void>();
    const reply = deferred<void>();
    const commit = db.storage.commit;
    db.storage.commit = async packet => {
      const result = await commit(packet);
      entered.resolve();
      await reply.promise;
      return result;
    };
    if (action === "save") {
      expect(session.submit(6, write("pending"))).toBe(true);
      await entered.promise;
    }
    const replay = action === "save" ? session.undo() : session[action]();
    await entered.promise;
    const accepted = session.capture(6)?.(write("b"));
    reply.resolve();
    expect(accepted).toBe(true);
    expect(await replay).toBe(action !== "save");
    expect(await session.flush()).toBe(true);
    const hidden = () =>
      session
        .page(6)
        ?.erasures.map(e => e.strokeId)
        .sort();
    expect(hidden()).toEqual(action === "undo" ? ["a"] : []);
    expect(session.getSnapshot().canRedo).toBe(false);
    expect(await session.undo()).toBe(true);
    expect(hidden()).toEqual(action === "undo" ? ["a", "b"] : ["b"]);
    expect(session.getSnapshot().canUndo).toBe(action !== "undo");
  }
);

it("撤销期间接收新笔，撤销栈不能把前笔的逆向动作记到后笔", async () => {
  const db = library(page());
  const session = await db.open();
  session.submit(6, write("a"));
  expect(await session.flush()).toBe(true);
  const finish = session.capture(6);
  if (!finish) throw new Error("未接管后笔");
  const undo = session.undo();
  expect(finish(write("b"))).toBe(true);
  expect(await undo).toBe(true);
  expect(await session.flush()).toBe(true);
  expect(await session.undo()).toBe(true);
  const hidden = session
    .page(6)
    ?.erasures.map(entry => entry.strokeId)
    .sort();
  expect(hidden).toEqual(["a", "b"]);
  expect(session.getSnapshot().canUndo).toBe(false);
});
