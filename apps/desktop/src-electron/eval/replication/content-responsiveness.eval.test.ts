// @vitest-environment node
import {
  host,
  resetAfterEach,
} from "../../main/modules/collaboration/__tests__/manager-node-document.mocks";
import { fork } from "node:child_process";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { NodeTree } from "@tau/collaboration";
import { setup } from "../../main/modules/collaboration/__tests__/manager-node-document.helpers";
import { ContentDocumentTable } from "../../main/modules/tables/content-document";
import { ContentDocumentIntents } from "../../main/modules/tables/content-document-intents";
import { ContentDocumentStateTable } from "../../main/modules/tables/content-document-state";
import { must } from "../../main/test-support";

afterEach(resetAfterEach);

type Phase = "open" | "reconcile" | "split" | "background" | "oversize" | "retry" | "oversize-open";

async function measure<T>(phase: Phase, paragraphs: number, run: () => Promise<T>) {
  const probe = fork(join(__dirname, "content-ipc-probe.mjs"), [], { execArgv: [] });
  const ready = Promise.withResolvers<void>();
  const report = Promise.withResolvers<number[]>();
  let responded = 0;
  probe.on("message", message => {
    if (message === "ready") ready.resolve();
    else if (typeof message === "number") {
      probe.send(message);
      responded++;
    } else if (Array.isArray(message)) report.resolve(message);
  });
  const failure = new Promise<never>((_, reject) => {
    probe.once("error", reject);
    probe.once("exit", code => reject(new Error(`IPC 探测进程退出，退出码 ${code}`)));
  });
  try {
    await Promise.race([ready.promise, failure]);
    const start = performance.now();
    let last = start;
    let maxGap = 0;
    const pulse = () => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
    };
    const timer = setInterval(pulse, 5);
    try {
      probe.send("start");
      const result = await run();
      pulse();
      const ipcDuringWork = responded;
      clearInterval(timer);
      probe.send("stop");
      const replies = (await Promise.race([report.promise, failure])).sort((a, b) => a - b);
      expect(replies.length).toBeGreaterThan(0);
      console.log(
        "content-responsiveness",
        JSON.stringify({
          phase,
          paragraphs,
          elapsedMs: Math.round(last - start),
          heartbeatMaxMs: Math.round(maxGap),
          ipcCount: replies.length,
          ipcDuringWork,
          ipcP95Ms: Math.round(replies[Math.ceil(replies.length * 0.95) - 1]),
          ipcMaxMs: Math.round(replies[replies.length - 1]),
        })
      );
      // 结束后才挤在一起回复全部探测，不能证明建档或首次保存期间主进程仍能工作。
      if (phase === "open" || phase === "split" || phase === "background")
        expect(ipcDuringWork).toBeGreaterThan(0);
      return result;
    } finally {
      clearInterval(timer);
    }
  } finally {
    probe.kill();
  }
}

type Fixture = Awaited<ReturnType<typeof setup>>;

function addContent({ db }: Fixture, id: number, paragraphs: string[]) {
  const seed = must(ContentDocumentTable.read(db, 7), "初始正文");
  db.prepare(
    "INSERT INTO contents(id,create_time,update_time,content,count,ref_count) VALUES(?,1,1,'[]',0,1)"
  ).run(id);
  ContentDocumentTable.commit(
    db,
    id,
    {
      documentId: "content-" + id,
      contracts: seed.contracts,
      content: paragraphs.map((text, index) => ({
        type: "paragraph",
        collabId: "p-" + index,
        tauContract: seed.content[0].tauContract,
        children: [{ type: "formatted", text }],
      })),
    },
    { installDocument: true, count: paragraphs.reduce((total, text) => total + text.length, 0) }
  );
  db.prepare(
    "INSERT INTO articles(id,title,create_time,update_time,content_id) VALUES(?,'长文',1,1,?)"
  ).run(id, id);
}

const bench = it.runIf(process.env.TAU_PERF_BENCH === "1");
bench.each([
  { paragraphs: 2000, length: 32 },
  { paragraphs: 282, length: 7280 },
])(
  "长正文首次打开、拆块和后台处理期间持续响应消息（$paragraphs 段）",
  async ({ paragraphs, length }) => {
    const f = await setup();
    const { db, sessionRuntime } = f;
    const texts = Array.from({ length: paragraphs }, (_, i) =>
      ("第" + i + "段" + "文".repeat(length)).slice(0, length)
    );
    addContent(f, 8, texts);
    const opened = await measure("open", paragraphs, () =>
      sessionRuntime.open(f.event, { contentId: 8 })
    );
    const session = sessionRuntime.requireSession(opened.documentId);
    const state = must(ContentDocumentStateTable.read(db, 8), "首次打开检查点");
    console.log("content-size", { paragraphs, stateBytes: state.state.byteLength });
    await measure("reconcile", paragraphs, () => sessionRuntime.project(session));
    const tree = new NodeTree(session.doc);
    try {
      const added = { ...tree.read()[0], collabId: "new", children: [{ text: "末段" }] };
      tree.insertNode(added, null, paragraphs, null, true);
      await measure("split", paragraphs, () => sessionRuntime.project(session));
    } finally {
      tree.dispose();
    }
    expect(db.prepare("SELECT content FROM contents WHERE id=8").pluck().get()).toBeNull();
    const saved = must(ContentDocumentTable.read(db, 8), "首次拆块后重读");
    expect(saved.content.map(node => node.children?.[0].text)).toEqual([...texts, "末段"]);
    expect(ContentDocumentStateTable.read(db, 8)?.projectionRevision).toBe(saved.revision);

    addContent(f, 9, texts);
    db.exec("UPDATE articles SET title='更名' WHERE id=9");
    expect(ContentDocumentIntents.initial(db, 9)?.initial.kind).toBe("initial");
    const page = await measure("background", paragraphs, () =>
      sessionRuntime.preparePendingContent()
    );
    expect(page?.results.find(item => item.contentId === 9)).toMatchObject({
      status: "prepared",
      pending: false,
    });
    expect(ContentDocumentIntents.read(db, 9)).toEqual([]);
    const prepared = must(ContentDocumentTable.read(db, 9), "后台建档后重读");
    expect(prepared.content.map(node => node.children?.[0].text)).toEqual(texts);
    expect(ContentDocumentStateTable.read(db, 9)?.projectionRevision).toBe(prepared.revision);
  },
  120000
);

bench("超限正文建档失败后其他后台正文仍能处理", async () => {
  const f = await setup();
  const { db, sessionRuntime } = f;
  host.replicaTables.add("content_document_states");
  await sessionRuntime.preparePendingContent();
  const paragraphs = 2000;
  addContent(
    f,
    8,
    Array.from({ length: paragraphs }, () => "字".repeat(1400))
  );
  const before = must(ContentDocumentTable.read(db, 8), "超限正文");
  const failed = await measure("oversize", paragraphs, () =>
    sessionRuntime.preparePendingContent()
  );
  expect(failed?.results.find(item => item.contentId === 8)?.status).toBe("failed");
  expect(ContentDocumentStateTable.read(db, 8)).toBeUndefined();
  expect(ContentDocumentTable.read(db, 8)?.revision).toBe(before.revision);
  addContent(f, 9, ["正常正文"]);
  const page = await measure("retry", paragraphs, () => sessionRuntime.preparePendingContent());
  expect(page?.results.find(item => item.contentId === 8)?.status).toBe("pending");
  expect(page?.results.find(item => item.contentId === 9)?.status).toBe("prepared");
  await measure("oversize-open", paragraphs, async () => {
    await expect(sessionRuntime.open(f.event, { contentId: 8 })).rejects.toMatchObject({
      code: "DOCUMENT_TOO_LARGE",
    });
  });
  expect(ContentDocumentStateTable.read(db, 8)).toBeUndefined();
  expect(ContentDocumentTable.read(db, 8)?.revision).toBe(before.revision);
}, 120000);
