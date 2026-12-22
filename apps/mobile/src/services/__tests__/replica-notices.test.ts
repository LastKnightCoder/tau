import { afterEach, expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
const events = vi.hoisted(() => ({
  deliver: undefined as ((event: { payload: unknown }) => void) | undefined,
  stop: vi.fn(),
}));
const chats = vi.hoisted(() => ({
  refresh: vi.fn<(database: string, check: () => void) => Promise<void>>(async () => undefined),
}));
vi.mock("../aiChat/chatController", () => ({ refreshChatLibrary: chats.refresh }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (_: string, callback: typeof events.deliver) => {
    events.deliver = callback;
    return events.stop;
  }),
}));
import { registerReplicaReader } from "../contentWriteCoordinator";
import { subscribeReplicaNotices } from "../replica-notices";
import { setActiveDatabase } from "../database-runtime";

afterEach(() => {
  events.deliver = undefined;
  events.stop.mockClear();
  chats.refresh.mockReset();
  setActiveDatabase("");
});

it("对话读取尚未完成时后续提交仍能刷新当前查询，结束订阅后不交付迟到对话", async () => {
  setActiveDatabase("library");
  let release: () => void = () => undefined,
    entered: () => void = () => undefined,
    durable = 0;
  const waiting = new Promise<void>(resolve => {
    release = resolve;
  });
  const reading = new Promise<void>(resolve => {
    entered = resolve;
  });
  let lateAccepted = false;
  chats.refresh.mockImplementationOnce(async (_database, check) => {
    entered();
    await waiting;
    check();
    lateAccepted = true;
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const observer = new QueryObserver(client, {
    queryKey: ["facts"],
    initialData: 0,
    queryFn: async () => durable,
  });
  const unsubscribe = observer.subscribe(() => undefined);
  const context = { database: "library", generation: "generation", version: 0 };
  const stop = await subscribeReplicaNotices(context, client);
  try {
    await reading;
    durable = 9;
    events.deliver?.({ payload: { ...context, tables: ["facts"] } });
    await vi.waitFor(() => expect(client.getQueryData(["facts"])).toBe(9));
    stop();
    release();
    await vi.waitFor(() =>
      expect(chats.refresh.mock.results[0]?.value).rejects.toThrow("DATABASE_REPLACED")
    );
    expect(lateAccepted).toBe(false);
  } finally {
    stop();
    release();
    unsubscribe();
    client.clear();
  }
});

it("原查询保持旧数据，接收期间的新提交在进行中的读取完成后继续追上，失效作用域不再刷新", async () => {
  setActiveDatabase("library");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const logs = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const diagnosticContext = {
    library: "a".repeat(16),
    actor: "b".repeat(16),
    syncRound: "round-1",
  };
  let reads = 0;
  let finish: ((value: string) => void) | undefined;
  const observer = new QueryObserver(client, {
    queryKey: ["facts"],
    initialData: "visible original",
    meta: { replicaTables: ["related", "facts"] },
    queryFn: async () => {
      reads++;
      if (reads === 2)
        return new Promise<string>(resolve => {
          finish = resolve;
        });
      return reads === 1 ? "subscription recovered" : "latest durable commit";
    },
  });
  const unsubscribe = observer.subscribe(() => undefined);
  const stop = await subscribeReplicaNotices(
    { database: "library", generation: "generation", version: 0 },
    client
  );
  const notice = (payload: unknown) => events.deliver?.({ payload });
  try {
    await vi.waitFor(() => expect(client.getQueryData(["facts"])).toBe("subscription recovered"));
    for (const payload of [
      null,
      {},
      { database: "other", generation: "generation", tables: ["facts"] },
      { database: "library", generation: "old", tables: ["facts"], diagnosticContext },
    ])
      notice(payload);
    await Promise.resolve();
    expect(reads).toBe(1);
    const committed = {
      database: "library",
      generation: "generation",
      tables: ["facts"],
      diagnosticContext,
    };
    client.setQueryData(["unclassified"], "prior");
    notice({ ...committed, tables: ["unrelated"] });
    await vi.waitFor(() =>
      expect(client.getQueryState(["unclassified"])?.isInvalidated).toBe(true)
    );
    expect(reads).toBe(1);
    notice(committed);
    await vi.waitFor(() => expect(reads).toBe(2));
    expect(client.getQueryData(["facts"])).toBe("subscription recovered");
    notice({ ...committed, tables: ["related"] });
    notice({ ...committed, tables: ["unrelated"] });
    if (!finish) throw new Error("pending native read absent");
    finish("earlier durable commit");
    await vi.waitFor(() => expect(client.getQueryData(["facts"])).toBe("latest durable commit"));
    expect(reads).toBe(3);
    setActiveDatabase("other");
    notice(committed);
    await Promise.resolve();
    expect(reads).toBe(3);
    stop();
    expect(events.stop).toHaveBeenCalledOnce();
    setActiveDatabase("library");
    notice(committed);
    await Promise.resolve();
    expect(reads).toBe(3);
    const recorded = logs.mock.calls
      .filter(call => call[0] === "[replica:apply]")
      .map(call => JSON.parse(String(call[1])));
    expect(recorded.some(event => event.action === "invalidate")).toBe(true);
    for (const reason of ["generation", "closed"])
      expect(
        recorded.some(
          event =>
            event.action === "late" &&
            event.reason === reason &&
            event.library === diagnosticContext.library
        )
      ).toBe(true);
  } finally {
    logs.mockRestore();
    stop();
    unsubscribe();
    client.clear();
  }
});

it("活动正文只接收本库同代次的提交，查询未完成也能合入，关闭后不再唤醒", async () => {
  setActiveDatabase("library");
  const context = { database: "library", generation: "generation", version: 0 };
  const client = new QueryClient();
  let release!: () => void;
  const waiting = new Promise<void>(resolve => {
    release = resolve;
  });
  const observer = new QueryObserver(client, { queryKey: ["pending"], queryFn: () => waiting });
  const unsubscribe = observer.subscribe(() => undefined);
  const stop = await subscribeReplicaNotices(context, client);
  let dirty = false;
  const close = registerReplicaReader(context, () => {
    dirty = true;
  });
  const deliver = (table: string, generation = context.generation) =>
    events.deliver?.({ payload: { ...context, generation, tables: [table] } });
  try {
    dirty = false;
    deliver("content_document_states", "old");
    deliver("content_document_history_receipts");
    expect(dirty).toBe(false);
    deliver("content_document_states");
    expect(dirty).toBe(true);
    close();
    dirty = false;
    deliver("contents");
    expect(dirty).toBe(false);
  } finally {
    close();
    stop();
    release();
    unsubscribe();
    client.clear();
  }
});

it("后台收到对话变更时保留通知，回前台补读最新历史", async () => {
  setActiveDatabase("library");
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const context = { database: "library", generation: "generation", version: 0 };
  const client = new QueryClient();
  const stop = await subscribeReplicaNotices(context, client);
  try {
    await vi.waitFor(() => expect(chats.refresh).toHaveBeenCalledOnce());
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    events.deliver?.({ payload: { ...context, tables: ["chat_session"] } });
    await client.invalidateQueries();
    expect(chats.refresh).toHaveBeenCalledOnce();
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(chats.refresh).toHaveBeenCalledTimes(2));
  } finally {
    stop();
    visibility.mockRestore();
    client.clear();
  }
});

it("书签首读在复制提交后迟到，不能覆盖本次提交", async () => {
  setActiveDatabase("library");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  const queryKey = ["ebooks", "library", "bookmarks", "pdf", 3];
  let release!: (value: number[]) => void;
  const stale = new Promise<number[]>(resolve => {
    release = resolve;
  });
  let durable: number[] = [];
  const observer = new QueryObserver(client, {
    queryKey,
    queryFn: () => (durable.length ? Promise.resolve(durable) : stale),
  });
  const context = { database: "library", generation: "generation", version: 0 };
  const stop = await subscribeReplicaNotices(context, client);
  // 初次订阅的全量刷新结束之后才挂载阅读器。
  await vi.waitFor(() => expect(chats.refresh.mock.calls.length).toBeGreaterThan(0));
  const unsubscribe = observer.subscribe(() => undefined);
  try {
    durable = [17];
    events.deliver?.({ payload: { ...context, tables: ["pdf_bookmarks"] } });
    await vi.waitFor(() => expect(observer.getCurrentResult().data).toEqual([17]));
    release([]);
    await stale;
    expect(client.getQueryData(queryKey)).toEqual([17]);
  } finally {
    stop();
    unsubscribe();
    client.clear();
  }
});
