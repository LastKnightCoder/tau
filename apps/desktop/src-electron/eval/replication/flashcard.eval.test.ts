// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");
import schema from "@tau/db-schema/schema/main.sql?raw";
import { mainReplicaBootstrapPreparation } from "@tau/database-replication/main/preparation";
import { prepareReplicaQuestionInput } from "../../main/modules/content-runtime/question-input";
import { inlineDocumentReferences } from "@tau/collaboration/replication";
import { prepareQuestionResources } from "@tau/db-schema/flashcard-content";
import { prepareLegacyFlashcardSchedules } from "@tau/database-replication/main/flashcard-projection";
import { flashcardReplicaProjection } from "@tau/database-replication/main/flashcard-projection";
import { ReplicaStore } from "@tau/database-replication/store";
import { ReplicaDriver } from "../../main/modules/database-replication/driver";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import FlashcardTable from "../../main/modules/tables/flashcard";
import { desktopReplicaCodecs } from "../../main/modules/database-replication/codecs";
import {
  flashcardPolicies,
  flashcardProjection,
  prepareFlashcardQuestion as question,
} from "./flashcard-fixture";
import type { ReplicaCheckpoint } from "@tau/db-schema/replication";
import { canonicalJson, resourceValueReference, valueReferences } from "@tau/db-schema/replication";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import { ReplicaRows } from "@tau/database-replication/rows";
import { rootPayload, STORAGE_PROTOCOL } from "@tau/db-schema/sync-protocol";
import { bytesHash } from "@tau/database-replication/transport";
import { auditMainReplicationCatalog } from "@tau/db-schema/main-replication";
import { readReplicationCatalog } from "@tau/database-replication/catalog";
import { ensureMainSchema, initializeReplicaMainSchema } from "../../main/modules/main-schema";
import { desktopMainReplicaStoreOptions } from "../../main/modules/database-replication/main-storage";
import {
  AutomaticReplicaSync,
  type ReplicaObjectProvider,
} from "@tau/database-replication/transport";
import {
  LoopbackReplicaProvider,
  startLocalReplicaRelay,
} from "../../main/modules/database-replication/local-relay";
import {
  fsrsSchedule,
  fsrsGradeOf,
  fsrsElapsedDays,
  fsrsStatusAfter,
} from "@tau/shared/fsrs-schedule";
import { mkdirSync, writeFileSync, createReadStream } from "node:fs";
import { resolve, join, relative, isAbsolute } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import Database from "better-sqlite3";
import {
  recoverMainReplicaProfile,
  recoverMainReplicaProfilePath,
  parseMainReplicaProfilePath,
} from "@tau/database-replication/main/profile-material";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import type { ReplicaDriver as SharedReplicaDriver } from "@tau/database-replication/driver";

const owned: ReplicaStore[] = [];
afterEach(() => {
  for (const store of owned.splice(0)) if (store.driver.db.open) store.close();
  vi.useRealTimers();
});
const state = (store: ReplicaStore) =>
  store.driver.db
    .prepare(
      "SELECT due_time,last_review_time,review_count,memory_stability,memory_difficulty,status,suspended FROM flashcards ORDER BY id"
    )
    .all();
async function open(
  actor: string,
  checkpoint?: ReplicaCheckpoint,
  seed?: string,
  options: {
    filename?: string;
    fullProfile?: boolean;
    fullReplay?: boolean;
    driver?: SharedReplicaDriver;
    initialize?(database: Database.Database): void;
  } = {}
) {
  const driver = options.driver ?? new ReplicaDriver({}, options.filename);
  if (options.fullProfile) {
    if (checkpoint) initializeReplicaMainSchema(driver.db, actor);
    else ensureMainSchema(driver.db);
  } else driver.db.exec(schema);
  if (seed) driver.db.exec(seed);
  options.initialize?.(driver.db);
  const policies = options.fullProfile
    ? auditMainReplicationCatalog(readReplicationCatalog(driver.db)).policies
    : flashcardPolicies(driver.db);
  const store = await ReplicaStore.open(
    driver,
    { source: "library", epoch: "flashcards", actor },
    policies,
    checkpoint,
    undefined,
    desktopReplicaCodecs,
    {
      ...(options.fullProfile
        ? desktopMainReplicaStoreOptions(policies)
        : { projector: flashcardProjection }),
      eventWindow: options.fullReplay ? false : undefined,
    }
  );
  owned.push(store);
  if (options.fullProfile) store.reconcile();
  return store;
}
async function exchange(left: ReplicaStore, right: ReplicaStore) {
  for (const [target, source] of [
    [left, right],
    [right, left],
  ]) {
    for (const frame of [...source.frames()].reverse()) {
      await target.receive(frame);
      await target.receive(frame);
    }
    target.reconcile();
  }
}
const current = (store: ReplicaStore) => {
  const managed = managedReplicaDatabase(store);
  const card = store.driver.db
    .prepare("SELECT id,deck_id FROM flashcards LIMIT 1")
    .safeIntegers(false)
    .get() as { id: number; deck_id: number };
  return { managed, card };
};

it.each(["Node", "WASM"])(
  "%s 旧题目答案的 JSON 键序不影响基线核验，实际答案变化仍须进入复制事务",
  async backend => {
    const runtime = backend === "WASM" ? await WasmReplicaRuntime.create() : undefined;
    const material = await question("legacy-answer");
    const data = { explanation: "reason", answer: "original" };
    // 真实旧库的答案键序曾使首次基线被误判为未捕获写入。
    const left = await open("legacy-json", undefined, undefined, {
      driver: runtime?.open(),
      initialize(db) {
        const deck = FlashcardTable.createDeck(db, { name: "legacy" });
        FlashcardTable.createFlashcard(db, {
          deckId: deck.id,
          type: "qa",
          ...material,
          data,
        });
      },
    });
    left.reconcile();
    const right = await open("receiver-json", left.checkpoint(), undefined, {
      driver: runtime?.open(),
    });
    right.reconcile();
    for (const store of [left, right])
      expect(
        JSON.parse(store.driver.db.prepare("SELECT data FROM flashcards").pluck().get() as string)
      ).toEqual(data);
    left.driver.db
      .prepare("UPDATE flashcards SET data=json_set(data,'$.answer','uncaptured')")
      .run();
    expect(() => left.reconcile()).toThrow("检测到未进入复制事务的写入");
  }
);

it.each(["Node", "WASM"])(
  "%s 两端离线复习全部计入排期和统计，暂停与另一端评分并发后保持暂停且重放顺序不影响结果",
  async backend => {
    const runtime = backend === "WASM" ? await WasmReplicaRuntime.create() : undefined;
    const create = (actor: string, checkpoint?: ReplicaCheckpoint) =>
      open(actor, checkpoint, undefined, { driver: runtime?.open() });
    vi.useFakeTimers();
    vi.setSystemTime(1700000000000);
    const left = await create("a"),
      right = await create("b", left.checkpoint()),
      full = await create("full", left.checkpoint());
    const db = managedReplicaDatabase(left);
    const material = await question("question");
    db.transaction(() => {
      const deck = FlashcardTable.createDeck(db, { name: "deck" });
      FlashcardTable.createFlashcard(db, {
        deckId: deck.id,
        type: "qa",
        ...material,
        data: { answer: "answer" },
      });
    })();
    await exchange(left, right);
    for (let round = 0; round < 3; round++) {
      vi.setSystemTime(1700000000000 + round * 86400000);
      for (const [store, rating] of [
        [left, "normal"],
        [right, "easy"],
      ] as const) {
        const { managed, card } = current(store);
        managed.transaction(() =>
          FlashcardTable.submitReview(managed, {
            cardId: card.id,
            deckId: card.deck_id,
            rating,
            notes: `${store.configuration.actor}-${round}`,
          })
        )();
      }
      if (round === 2) {
        const { managed, card } = current(left);
        managed.transaction(() =>
          FlashcardTable.updateFlashcard(managed, { id: card.id, status: "suspended" })
        )();
      }
      await exchange(left, right);
      for (const store of [left, right])
        expect(store.driver.db.prepare("SELECT review_count FROM flashcards").pluck().get()).toBe(
          BigInt((round + 1) * 2)
        );
    }
    expect(state(left)).toEqual(state(right));
    expect(state(left)[0]).toMatchObject({ status: "suspended", suspended: 1n, review_count: 6n });
    const { managed, card } = current(left);
    managed.transaction(() =>
      FlashcardTable.updateFlashcard(managed, {
        id: card.id,
        status: "review",
        suspensionToken: FlashcardTable.getFlashcard(managed, card.id)?.data.srs?.suspensionToken,
      })
    )();
    await exchange(left, right);
    for (const frame of [...left.frames()].reverse()) await full.receive(frame);
    full.reconcile();
    expect(state(full)).toEqual(state(left));
    expect(state(right)).toEqual(state(left));
    expect(
      left.driver.db
        .prepare(
          "SELECT json_extract(notes,'$.notes') FROM flashcard_reviews ORDER BY json_extract(notes,'$.notes')"
        )
        .pluck()
        .all()
    ).toEqual(["a-0", "a-1", "a-2", "b-0", "b-1", "b-2"]);
    expect(state(left)[0]).toMatchObject({ status: "review", suspended: 0n });
    expect(
      right
        .diagnosticSummary()
        .recent.some(
          event =>
            event.phase === "plan" && (event.fsrs ?? 0) >= 6 && event.tables?.includes("flashcards")
        )
    ).toBe(true);
  }
);
it("插件评分回执在排期投影重建后仍可撤销，撤销结果可同步", async () => {
  const left = await open("plugin-review");
  const db = managedReplicaDatabase(left);
  const material = await question("question");
  db.transaction(() => {
    const deck = FlashcardTable.createDeck(db, { name: "deck" });
    FlashcardTable.createFlashcard(db, {
      deckId: deck.id,
      type: "qa",
      ...material,
      data: { answer: "a" },
    });
  })();
  const right = await open("plugin-peer", left.checkpoint());
  const before = state(left);
  const [card] = FlashcardTable.listPluginCards(db, {});
  const review = db.transaction(() =>
    FlashcardTable.submitReview(db, {
      cardId: card.id,
      deckId: card.deckId,
      rating: "normal",
      expectedRevision: card.reviewRevision,
    })
  )();
  if (!review) throw new Error("review absent");
  await exchange(left, right);
  expect(state(right)).toEqual(state(left));
  expect(FlashcardTable.listPluginCards(db, {})[0].reviewRevision).toEqual(review.reviewRevision);
  const restored = db.transaction(() =>
    FlashcardTable.undoReview(db, { ...review.undo, expectedRevision: review.reviewRevision })
  )();
  await exchange(left, right);
  expect(state(right)).toEqual(before);
  expect(FlashcardTable.listPluginCards(db, {})[0].reviewRevision).toEqual(
    restored?.card.reviewRevision
  );
});

it("撤销只移除本人最近一次评分，另一端评分到达后旧撤销凭据不能覆盖合并排期", async () => {
  const left = await open("a"),
    right = await open("b", left.checkpoint());
  const db = managedReplicaDatabase(left);
  const material = await question("question");
  db.transaction(() => {
    const deck = FlashcardTable.createDeck(db, { name: "deck" });
    FlashcardTable.createFlashcard(db, {
      deckId: deck.id,
      type: "qa",
      ...material,
      data: { answer: "a" },
    });
  })();
  await exchange(left, right);
  const before = state(left),
    l = current(left),
    r = current(right);
  const first = l.managed.transaction(() =>
    FlashcardTable.submitReview(l.managed, {
      cardId: l.card.id,
      deckId: l.card.deck_id,
      rating: "normal",
    })
  )();
  if (!first) throw new Error("review absent");
  const legacyReceipt = { ...first.undo };
  delete legacyReceipt.scheduleToken;
  expect(() =>
    l.managed.transaction(() => FlashcardTable.undoReview(l.managed, legacyReceipt))()
  ).toThrow("评分记录已变化");
  l.managed.transaction(() => FlashcardTable.undoReview(l.managed, first.undo))();
  expect(state(left)).toEqual(before);
  const second = l.managed.transaction(() =>
    FlashcardTable.submitReview(l.managed, {
      cardId: l.card.id,
      deckId: l.card.deck_id,
      rating: "normal",
    })
  )();
  if (!second) throw new Error("review absent");
  r.managed.transaction(() =>
    FlashcardTable.submitReview(r.managed, {
      cardId: r.card.id,
      deckId: r.card.deck_id,
      rating: "hard",
    })
  )();
  await exchange(left, right);
  const merged = state(left);
  expect(() =>
    l.managed.transaction(() => FlashcardTable.undoReview(l.managed, second.undo))()
  ).toThrow("评分记录已变化");
  expect(state(left)).toEqual(merged);
  expect(merged[0]).toMatchObject({ review_count: 2n });
});
it("旧历史只作为保留材料，首次准备保存原排期而新增评分从共同起点推进", async () => {
  const sql =
    "INSERT INTO flashcard_decks(id,name,create_time,update_time)VALUES(1,'old deck',1,1);INSERT INTO flashcards(id,deck_id,type,prompt,detail,data,due_time,last_review_time,review_count,memory_stability,memory_difficulty,status,create_time,update_time)VALUES(7,1,'qa','[]','[]','{}',1700100000000,1700000000000,9,5.25,4.5,'review',1,2);INSERT INTO flashcard_reviews(card_id,deck_id,rating,review_time,interval)VALUES(7,1,'easy',1600000000000,123)";
  const driver = new ReplicaDriver();
  driver.db.exec(schema + sql);
  const preparation = mainReplicaBootstrapPreparation("library", flashcardPolicies(driver.db));
  if (!preparation) throw new Error("闪卡首次准备未装配");
  await preparation.run(driver.db, () => undefined, driver);
  const store = await ReplicaStore.open(
    driver,
    { source: "library", epoch: "flashcards", actor: "a" },
    flashcardPolicies(driver.db),
    undefined,
    undefined,
    desktopReplicaCodecs,
    { projector: flashcardProjection }
  );
  owned.push(store);
  store.reconcile();
  expect(state(store)[0]).toMatchObject({
    review_count: 9n,
    memory_stability: 5.25,
    due_time: 1700100000000n,
  });
  const { managed, card } = current(store);
  managed.transaction(() =>
    FlashcardTable.submitReview(managed, {
      cardId: card.id,
      deckId: card.deck_id,
      rating: "normal",
    })
  )();
  expect(state(store)[0]).toMatchObject({ review_count: 10n });
  expect(
    store.driver.db
      .prepare("SELECT interval FROM flashcard_reviews WHERE schedule_version IS NULL")
      .pluck()
      .get()
  ).toBe(123n);
});

it("旧卡共同起点失败回滚，带版本评分或未知队列不能被重新解释", () => {
  const driver = new ReplicaDriver();
  driver.db.exec(schema);
  driver.db.exec(
    "INSERT INTO flashcard_decks(id,name,create_time,update_time)VALUES(1,'old',1,1);INSERT INTO flashcards(id,deck_id,type,prompt,data,due_time,review_count,status,create_time,update_time)VALUES(7,1,'qa','[]','{}',100,3,'review',1,2);CREATE TRIGGER fail_seed BEFORE UPDATE OF schedule_seed ON flashcards BEGIN SELECT RAISE(ABORT,'seed-failure');END"
  );
  try {
    const before = driver.db.prepare("SELECT * FROM flashcards").all();
    expect(() => prepareLegacyFlashcardSchedules(driver.db, () => undefined)).toThrow(
      "seed-failure"
    );
    expect(driver.db.prepare("SELECT * FROM flashcards").all()).toEqual(before);
    driver.db.exec(
      "DROP TRIGGER fail_seed;INSERT INTO flashcard_reviews(card_id,deck_id,rating,review_time,interval,schedule_version)VALUES(7,1,'normal',10,100,1)"
    );
    expect(() => prepareLegacyFlashcardSchedules(driver.db, () => undefined)).toThrow(
      "有版本评分但缺共同起点"
    );
    expect(driver.db.prepare("SELECT * FROM flashcards").all()).toEqual(before);
    driver.db.exec(
      "DELETE FROM flashcard_reviews;INSERT INTO replica_inbox VALUES('unknown',x'00FF80',NULL,'received',NULL)"
    );
    expect(() => prepareLegacyFlashcardSchedules(driver.db, () => undefined)).toThrow(
      "已有复制材料需显式迁移"
    );
    expect(driver.db.prepare("SELECT hex(payload) FROM replica_inbox").pluck().get()).toBe(
      "00FF80"
    );
    expect(driver.db.prepare("SELECT * FROM flashcards").all()).toEqual(before);
  } finally {
    driver.db.close();
  }
});

it("并发改题型与题面按完整题目快照竞争，不拼出混合答案且坏契约写入完整回滚", async () => {
  const left = await open("a"),
    right = await open("b", left.checkpoint());
  const initial = await question("original"),
    a = await question("left"),
    b = await question("right");
  const db = managedReplicaDatabase(left);
  db.transaction(() => {
    const deck = FlashcardTable.createDeck(db, { name: "snapshot" });
    FlashcardTable.createFlashcard(db, {
      deckId: deck.id,
      type: "qa",
      ...initial,
      data: { answer: "original" },
    });
  })();
  await exchange(left, right);
  const l = current(left),
    r = current(right);
  l.managed.transaction(() =>
    FlashcardTable.updateFlashcard(l.managed, {
      id: l.card.id,
      type: "boolean",
      ...a,
      data: { booleanAnswer: true },
    })
  )();
  r.managed.transaction(() =>
    FlashcardTable.updateFlashcard(r.managed, {
      id: r.card.id,
      type: "qa",
      ...b,
      data: { answer: "right answer" },
    })
  )();
  await exchange(left, right);
  const view = (store: ReplicaStore) => {
    const row = store.driver.db.prepare("SELECT type,prompt,data FROM flashcards").get() as {
      type: string;
      prompt: string;
      data: string;
    };
    return {
      type: row.type,
      text: JSON.parse(row.prompt)[0].children[0].text,
      data: Object.fromEntries(
        Object.entries(JSON.parse(row.data)).filter(([key]) => key !== "srs")
      ),
    };
  };
  expect([
    { type: "boolean", text: "left", data: { booleanAnswer: true } },
    { type: "qa", text: "right", data: { answer: "right answer" } },
  ]).toContainEqual(view(left));
  expect(view(right)).toEqual(view(left));
  const before = view(left),
    frames = left.frames();
  expect(() =>
    l.managed.transaction(() =>
      FlashcardTable.updateFlashcard(l.managed, {
        id: l.card.id,
        prompt: [{ type: "paragraph", children: [{ type: "formatted", text: "unprepared" }] }],
        promptContracts: {},
      })
    )()
  ).toThrow("契约");
  expect(view(left)).toEqual(before);
  expect(left.frames()).toEqual(frames);
});

it.runIf(process.env.TAU_STAGE3_BUSINESS_STRESS === "1")(
  "完整规则下并发评分及撤销经HTTP故障、真实COMMIT回滚与冷重开后按全部有效评分收敛",
  async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1700000000000);
    vi.stubEnv("TZ", "UTC");
    const directory = resolve("../../output/replica-business/flashcard-combined", randomUUID());
    mkdirSync(directory, { recursive: true });
    const options = (name: string) => ({
      fullProfile: true,
      filename: join(directory, `${name}.db`),
    });
    const left = await open("a", undefined, undefined, options("left")),
      checkpoint = left.checkpoint();
    let right = await open("b", checkpoint, undefined, options("right"));
    const oracle = await open("oracle", checkpoint, undefined, {
      ...options("oracle"),
      fullReplay: true,
    });
    const count = 32,
      rounds = 3,
      baseTime = 1700000000000;
    const db = managedReplicaDatabase(left),
      material = await question("full-profile");
    db.transaction(() => {
      const deck = FlashcardTable.createDeck(db, {
        name: "full-profile",
        meta: {
          schedule: {
            enableFuzz: false,
            dayCutoffHour: 0,
            learningStepsMinutes: [],
            relearningStepsMinutes: [],
          },
        },
      });
      for (let at = 0; at < count; at++)
        FlashcardTable.createFlashcard(db, {
          deckId: deck.id,
          type: "qa",
          ...material,
          data: { answer: `answer-${at}` },
        });
    })();
    await exchange(left, right);
    const card = (store: ReplicaStore, at: number) => {
      const row = store.driver.db
        .prepare("SELECT id,deck_id FROM flashcards WHERE json_extract(data,'$.answer')=?")
        .safeIntegers(false)
        .get(`answer-${at}`) as { id: number; deck_id: number } | undefined;
      if (!row) throw new Error("pressure card absent");
      return row;
    };
    type Review = {
      card: number;
      notes: string;
      rating: "normal" | "easy";
      time: number;
      clock: string;
      actor: string;
      sequence: string;
      undone: boolean;
    };
    const reviews: Review[] = [];
    const submit = (store: ReplicaStore, at: number, round: number, rating: Review["rating"]) => {
      const local = card(store, at),
        managed = managedReplicaDatabase(store);
      const time = baseTime + (round + 1) * 86400000 + at * 10 + (store === left ? 0 : 5);
      vi.setSystemTime(time);
      const notes = `${store.configuration.actor}-${round}-${at}`;
      const result = FlashcardTable.submitReview(managed, {
        cardId: local.id,
        deckId: local.deck_id,
        rating,
        notes,
      });
      if (!result) throw new Error("pressure review absent");
      const stamp = store.driver.db
        .prepare(
          "SELECT lamport AS clock,actor,sequence FROM replica_events WHERE actor=? ORDER BY sequence DESC LIMIT 1"
        )
        .safeIntegers(true)
        .get(store.configuration.actor) as { clock: bigint; actor: string; sequence: bigint };
      const entry = {
        card: at,
        notes,
        rating,
        time,
        clock: String(stamp.clock),
        actor: stamp.actor,
        sequence: String(stamp.sequence),
        undone: false,
      };
      reviews.push(entry);
      return { entry, undo: result.undo, managed };
    };
    const relay = await startLocalReplicaRelay({ database: join(directory, "relay.db") });
    const provider = new LoopbackReplicaProvider(relay.url, relay.token);
    let offline = true,
      loseAck = true,
      puts = 0,
      lostAcks = 0,
      offlineFailures = 0,
      validUndos = 0,
      staleUndos = 0;
    const flaky: ReplicaObjectProvider = {
      get: name => provider.get(name),
      async list(...args) {
        const page = await provider.list(...args);
        return { ...page, names: page.names.toReversed() };
      },
      async putImmutable(name, bytes) {
        if (offline) {
          offlineFailures++;
          throw new Error("REPLICA_HTTP_503");
        }
        puts++;
        await provider.putImmutable(name, bytes);
        if (loseAck && name.includes("/events/")) {
          loseAck = false;
          lostAcks++;
          throw new Error("REPLICA_UPLOAD_ACK_LOST");
        }
      },
    };
    const syncs = [
      new AutomaticReplicaSync(left, flaky, 1, 600000),
      new AutomaticReplicaSync(right, flaky, 1, 600000),
    ];
    const flush = async () => {
      for (let pass = 0; pass < 3; pass++) for (const sync of syncs) await sync.flush();
    };
    try {
      // 延迟外键在最外层COMMIT才失败，评分、排期、原件与发件必须一起回滚。
      const beforeRows = canonicalJson(left.logicalRows()),
        beforeFrames = left.frames();
      left.driver.db.exec(
        "CREATE TEMP TABLE fail_parent(id INTEGER PRIMARY KEY);CREATE TEMP TABLE fail_child(id INTEGER REFERENCES fail_parent(id) DEFERRABLE INITIALLY DEFERRED);CREATE TEMP TRIGGER fail_review_commit AFTER INSERT ON main.flashcard_reviews WHEN json_extract(NEW.notes,'$.notes')='commit-failure' BEGIN INSERT INTO fail_child VALUES(1);END"
      );
      const first = card(left, 0);
      expect(() =>
        FlashcardTable.submitReview(db, {
          cardId: first.id,
          deckId: first.deck_id,
          rating: "normal",
          notes: "commit-failure",
        })
      ).toThrow("FOREIGN KEY");
      expect(canonicalJson(left.logicalRows())).toBe(beforeRows);
      expect(left.frames()).toEqual(beforeFrames);
      left.driver.db.exec(
        "DROP TRIGGER fail_review_commit;DROP TABLE fail_child;DROP TABLE fail_parent"
      );
      for (let round = 0; round < rounds; round++) {
        const stale = [];
        for (let at = 0; at < count; at++) {
          const own = submit(left, at, round, "normal");
          if (at % 4 === 0) {
            FlashcardTable.undoReview(own.managed, own.undo);
            own.entry.undone = true;
            validUndos++;
          } else if (at % 4 === 1) stale.push(own);
          if (round === rounds - 1 && at % 4 === 3)
            FlashcardTable.updateFlashcard(db, { id: card(left, at).id, status: "suspended" });
          submit(right, at, round, "easy");
        }
        if (round === 0) {
          await expect(syncs[0].start()).rejects.toThrow("REPLICA_HTTP_503");
          offline = false;
          await expect(syncs[0].flush()).rejects.toThrow("REPLICA_UPLOAD_ACK_LOST");
          await syncs[1].start();
        }
        await flush();
        for (const own of stale) {
          const before = canonicalJson(left.logicalRows()),
            frames = left.frames();
          expect(() => FlashcardTable.undoReview(own.managed, own.undo)).toThrow("评分记录已变化");
          expect(canonicalJson(left.logicalRows())).toBe(before);
          expect(left.frames()).toEqual(frames);
          staleUndos++;
        }
      }
      for (const sync of syncs) await sync.stop();
      right.close();
      right = await open("b", undefined, undefined, options("right"));
      const cold = new AutomaticReplicaSync(right, flaky, 1, 600000),
        beforePuts = puts;
      syncs.push(cold);
      await cold.start();
      expect(puts).toBe(beforePuts);
      await cold.stop();
      const frames = [...left.frames(), ...right.frames()];
      for (const frame of frames.toReversed()) {
        await oracle.receive(frame);
        await oracle.receive(frame);
      }
      oracle.reconcile();
      const expected = Array.from({ length: count }, (_, at) => {
        const ordered = reviews
          .filter(review => review.card === at && !review.undone)
          .sort((a, b) =>
            BigInt(a.clock) < BigInt(b.clock)
              ? -1
              : BigInt(a.clock) > BigInt(b.clock)
                ? 1
                : a.actor.localeCompare(b.actor) || Number(BigInt(a.sequence) - BigInt(b.sequence))
          );
        let memory: { stability: number; difficulty: number } | null = null,
          last: number | null = null,
          due = 0,
          status = "new";
        for (const review of ordered) {
          const next = fsrsSchedule(
            memory,
            fsrsElapsedDays(last, review.time),
            fsrsGradeOf(review.rating)
          );
          memory = next;
          last = review.time;
          const reviewed = new Date(last);
          due = Date.UTC(
            reviewed.getUTCFullYear(),
            reviewed.getUTCMonth(),
            reviewed.getUTCDate() + Math.max(1, Math.round(next.intervalDays))
          );
          status = fsrsStatusAfter(next.intervalDays);
        }
        return {
          answer: `answer-${at}`,
          review_count: ordered.length,
          due_time: due,
          last_review_time: last,
          memory_stability: memory?.stability,
          memory_difficulty: memory?.difficulty,
          status: at % 4 === 3 ? "suspended" : status,
          suspended: at % 4 === 3 ? 1 : 0,
        };
      }).sort((a, b) => a.answer.localeCompare(b.answer));
      for (const store of [left, right, oracle]) {
        expect(
          store.driver.db
            .prepare(
              "SELECT json_extract(data,'$.answer') AS answer,review_count,due_time,last_review_time,memory_stability,memory_difficulty,status,suspended FROM flashcards ORDER BY answer"
            )
            .safeIntegers(false)
            .all()
        ).toEqual(expected);
        expect(
          store.driver.db
            .prepare(
              "SELECT json_extract(notes,'$.notes') FROM flashcard_reviews ORDER BY json_extract(notes,'$.notes')"
            )
            .pluck()
            .all()
        ).toEqual(
          reviews
            .filter(review => !review.undone)
            .map(review => review.notes)
            .sort()
        );
        expect(store.backlog()).toEqual({
          waiting: false,
          conflict: false,
          incompatible: false,
          invalid: false,
        });
        expect(store.driver.db.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(store.driver.db.pragma("foreign_key_check")).toEqual([]);
        expect(canonicalJson(store.logicalRows())).toBe(canonicalJson(left.logicalRows()));
      }
      expect(offlineFailures).toBeGreaterThan(0);
      expect(lostAcks).toBe(1);
      writeFileSync(
        join(directory, "expectations.json"),
        JSON.stringify({ reviews, schedules: expected }, null, 2)
      );
      writeFileSync(
        join(directory, "summary.json"),
        JSON.stringify(
          {
            passed: true,
            fullProfile: true,
            cards: count,
            rounds,
            submittedReviews: reviews.length,
            retainedReviews: reviews.filter(review => !review.undone).length,
            validUndos,
            staleUndos,
            commitRollbacks: 1,
            offlineFailures,
            lostAcks,
            coldPuts: puts - beforePuts,
            frames: left.frames().length,
            reverseDuplicateReplay: true,
          },
          null,
          2
        )
      );
      console.info("[flashcard-combined]", directory);
    } finally {
      vi.unstubAllEnvs();
      for (const sync of syncs) await sync.stop();
      await relay.close();
    }
  },
  180000
);

it.runIf(Boolean(process.env.TAU_REPLICA_PROJECTION_SOURCE))(
  "真实全库的重复投影保持原事实和发件，只测量选定业务的刷新成本",
  async () => {
    const source = resolve(process.env.TAU_REPLICA_PROJECTION_SOURCE ?? "");
    const within = relative(resolve("../../output/replica-business"), source);
    if (isAbsolute(within) || within.startsWith(".."))
      throw new Error("isolated validation source required");
    const sha = async (path: string) => {
      const hash = createHash("sha256");
      for await (const part of createReadStream(path)) hash.update(part);
      return hash.digest("hex");
    };
    const originalHash = await sha(source),
      original = new Database(source, { readonly: true, fileMustExist: true });
    const directory = resolve(
      "../../output/replica-business/projection-binding-benchmark",
      randomUUID()
    );
    mkdirSync(directory, { recursive: true });
    try {
      await original.backup(join(directory, "main.db"));
    } finally {
      original.close();
    }
    const db = new Database(join(directory, "main.db"));
    let observer: ReplicaStore | undefined;
    try {
      const profile = await recoverMainReplicaProfile(
        db,
        db.prepare("SELECT profile_hash FROM replica_state").pluck().get() as string
      );
      const hashRows = (sql: string) => {
        const hash = createHash("sha256");
        for (const row of db.prepare(sql).safeIntegers().raw().iterate())
          hash.update(
            JSON.stringify(row, (_key, value: unknown) =>
              typeof value === "bigint" ? { integer: String(value) } : value
            )
          );
        return hash.digest("hex");
      };
      const snapshot = () =>
        [
          ...(cycle
            ? profile.tables.map(table => {
                const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
                return `SELECT * FROM ${quote(table.name)} ORDER BY ${table.primaryKey.map(quote).join(",")}`;
              })
            : []),
          "SELECT * FROM flashcards ORDER BY id",
          "SELECT * FROM flashcard_reviews ORDER BY id",
          "SELECT * FROM replica_state",
          "SELECT * FROM replica_events ORDER BY id",
          "SELECT * FROM replica_outbox ORDER BY event_id",
        ].map(hashRows);
      const all = process.env.TAU_REPLICA_PROJECTION_ALL === "1";
      const cycle = process.env.TAU_REPLICA_PROJECTION_CYCLE === "1";
      if (cycle) {
        const policies = auditMainReplicationCatalog(readReplicationCatalog(db)).policies;
        const options = { ...desktopMainReplicaStoreOptions(policies) };
        if (process.env.TAU_REPLICA_PROJECTION_CONSERVATIVE === "1") {
          const project = options.projector!;
          const publication = options.publicationPolicy!;
          options.projector = (db, profile) => ({
            ...project(db, profile),
            localInputs: undefined,
          });
          options.publicationPolicy = (db, profile, codecs) => ({
            ...publication(db, profile, codecs),
            localInputs: undefined,
          });
        }
        const current = db.prepare("SELECT source_id,epoch,actor_id FROM replica_state").get() as {
          source_id: string;
          epoch: string;
          actor_id: string;
        };
        const schemaRevision = Number(
          db.prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'").pluck().get()
        );
        const rawPath = db
          .prepare("SELECT value FROM schema_meta WHERE key='replica:profile-path'")
          .pluck()
          .get() as string | undefined;
        const path =
          rawPath === undefined
            ? parseMainReplicaProfilePath(undefined, {
                sourceId: current.source_id,
                epoch: current.epoch,
                actor: current.actor_id,
                generation: db
                  .prepare("SELECT value FROM schema_meta WHERE key='local_generation'")
                  .pluck()
                  .get() as string,
                schemaRevision,
                profileHash: profile.hash,
              })
            : JSON.parse(rawPath);
        const anchor = {
          sourceId: current.source_id,
          epoch: current.epoch,
          actor: current.actor_id,
          generation: path.generation,
          schemaRevision: path.steps[0].schemaRevision,
          profileHash: path.steps[0].profile,
        };
        observer = await ReplicaStore.open(
          new ReplicaDriver({}, db),
          {
            source: current.source_id,
            epoch: current.epoch,
            actor: current.actor_id,
          },
          policies,
          undefined,
          undefined,
          desktopReplicaCodecs,
          {
            ...options,
            resolvePreviousProfiles: async (database, profile) =>
              (await recoverMainReplicaProfilePath(database, anchor, profile, schemaRevision))
                .previousProfiles,
          }
        );
        observer.reconcile();
      }
      const before = snapshot(),
        projection = all
          ? desktopMainReplicaStoreOptions(
              auditMainReplicationCatalog(readReplicationCatalog(db)).policies
            ).projector!(db, profile)
          : flashcardReplicaProjection(db, profile),
        durations: number[] = [];
      for (let pass = 0; pass < 3; pass++) {
        const started = performance.now();
        if (observer) {
          const previousStamp = observer.driver.stamp();
          observer.driver.start(["resource_local_files"]);
          let bytes: Buffer;
          try {
            db.prepare(
              "UPDATE resource_local_files SET file_path=file_path||'.benchmark' WHERE blob_id=(SELECT blob_id FROM resource_local_files ORDER BY blob_id LIMIT 1)"
            ).run();
            bytes = observer.driver.take();
          } finally {
            observer.driver.stop();
          }
          observer.invalidatePlanning({ previousStamp, changes: observer.driver.inspect(bytes) });
          observer.reconcile();
        } else {
          db.exec("BEGIN");
          const changed = projection.apply(undefined);
          if (!all) expect(changed).toEqual([]);
          db.exec("ROLLBACK");
        }
        durations.push(performance.now() - started);
        expect(snapshot()).toEqual(before);
      }
      const report = {
        passed: true,
        label: process.env.TAU_REPLICA_PROJECTION_LABEL ?? "current",
        cycle,
        factTablesVerified: cycle ? profile.tables.length : undefined,
        durationsMs: durations,
        identities: Number(db.prepare("SELECT count(*) FROM replica_identity").pluck().get()),
        flashcards: Number(db.prepare("SELECT count(*) FROM flashcards").pluck().get()),
        reviews: Number(db.prepare("SELECT count(*) FROM flashcard_reviews").pluck().get()),
        sourceUnchanged: (await sha(source)) === originalHash,
        sqlStateHashes: before,
        peakRssKiB: process.resourceUsage().maxRSS,
        scope: `isolated Node ${cycle ? "private observation" : all ? "all storage" : "flashcard"} benchmark; not mobile or whole-sync memory`,
      };
      expect(report.sourceUnchanged).toBe(true);
      writeFileSync(join(directory, "summary.json"), JSON.stringify(report, null, 2));
      console.info("[projection-binding-benchmark]", directory, durations);
    } finally {
      if (observer?.driver.db.open) observer.close();
      else if (db.open) db.close();
    }
  },
  process.env.TAU_REPLICA_PROJECTION_CYCLE === "1" ? 600000 : 180000
);

it("复习一张卡只重算该卡的评分，移动评分时同时更新新旧卡片", async () => {
  const store = await open("review-scope");
  const db = managedReplicaDatabase(store);
  const material = await question("scope");
  const deck = FlashcardTable.createDeck(db, { name: "scope" });
  const create = () =>
    FlashcardTable.createFlashcard(db, {
      deckId: deck.id,
      type: "qa",
      ...material,
      data: { answer: "answer" },
    });
  const [first, second] = db.transaction(() => [create(), create()] as const)();
  for (const card of [first, second]) {
    const before = store.diagnostics.snapshot().recent.length;
    FlashcardTable.submitReview(db, { cardId: card.id, deckId: deck.id, rating: "normal" });
    const projection = store.diagnostics
      .snapshot()
      .recent.slice(before)
      .findLast(event => event.fsrs !== undefined);
    expect(projection?.fsrs).toBe(1);
  }
  db.prepare("UPDATE flashcard_reviews SET card_id=? WHERE card_id=?").run(second.id, first.id);
  expect(state(store)).toMatchObject([{ review_count: 0n }, { review_count: 2n }]);
  store.assertOriginalReplay();
});

it("学习步跨端重放，重置与改期使用新起点且保留历史", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.UTC(2026, 0, 1, 8));
  const left = await open("learning-left"),
    right = await open("learning-right", left.checkpoint());
  const db = managedReplicaDatabase(left);
  const material = await question("steps");
  const created = db.transaction(() => {
    const deck = FlashcardTable.createDeck(db, { name: "steps" });
    FlashcardTable.saveScheduleConfig(db, { learningStepsMinutes: [2, 17] });
    return FlashcardTable.createFlashcard(db, {
      deckId: deck.id,
      type: "qa",
      ...material,
      data: { answer: "answer" },
    });
  })();
  FlashcardTable.submitReview(db, { cardId: created.id, deckId: created.deckId, rating: "hard" });
  await exchange(left, right);
  const remote = current(right);
  const read = () => FlashcardTable.getFlashcard(remote.managed, remote.card.id);
  expect(read()).toMatchObject({
    status: "learning",
    reviewCount: 1,
    dueTime: Date.now() + 120_000,
    data: { srs: { learning: { kind: "new", stepIndex: 0 } } },
  });
  vi.setSystemTime(Date.now() + 120_000);
  FlashcardTable.submitReview(remote.managed, {
    cardId: remote.card.id,
    deckId: remote.card.deck_id,
    rating: "normal",
  });
  await exchange(left, right);
  expect(FlashcardTable.getFlashcard(db, created.id)?.data.srs?.learning).toEqual({
    kind: "new",
    stepIndex: 1,
  });
  const reset = FlashcardTable.resetCardProgress(db, created.id);
  if (!reset) throw new Error("reset missing");
  await exchange(left, right);
  expect(read()).toMatchObject({
    status: "new",
    reviewCount: 0,
    memoryStability: null,
    dueTime: Date.now(),
  });
  expect(right.driver.db.prepare("SELECT count(*) FROM flashcard_reviews").pluck().get()).toBe(2n);
  FlashcardTable.restoreCardProgress(db, reset.previous);
  await exchange(left, right);
  expect(read()).toMatchObject({
    status: "learning",
    reviewCount: 2,
    data: { srs: { learning: { kind: "new", stepIndex: 1 } } },
  });
  FlashcardTable.rescheduleCards(db, { cardIds: [created.id], days: 10, syncStability: true });
  await exchange(left, right);
  expect(read()).toMatchObject({ status: "review", memoryStability: 10 });
  expect(read()?.dueTime).toBe(FlashcardTable.getFlashcard(db, created.id)?.dueTime);
});

it("同一张图替换来源后只同步当前的库内文件，外链裁剪结果仍须同步", async () => {
  const url = "https://images.example.org/triangle.png";
  const local = "tau-resource:" + "a".repeat(64);
  const original = await prepareQuestionResources({
    prompt: [{ type: "image", url, children: [{ type: "formatted", text: "" }] }],
    promptContracts: {},
  });
  const resources = (card: typeof original) =>
    new Set(
      inlineDocumentReferences({ content: card.prompt, contracts: card.promptContracts }).map(ref =>
        canonicalJson(ref)
      )
    );
  const required = new Set([canonicalJson(resourceValueReference(local))]);
  expect(resources(original)).toEqual(new Set());
  // 换图时编辑器会沿用旧节点的契约，不能靠创建新节点来通过测试。
  const replace = (card: typeof original, source: string, previewUrl = source) =>
    prepareQuestionResources({
      ...card,
      prompt: [{ ...card.prompt[0], url: source, previewUrl }],
    });
  const uploaded = await replace(original, local);
  expect(resources(uploaded)).toEqual(required);
  const linked = await replace(uploaded, url);
  expect(resources(linked)).toEqual(new Set());
  expect(linked.prompt[0]).toMatchObject({ type: "image", url, previewUrl: url });
  const cropped = await replace(linked, url, local);
  expect(resources(cropped)).toEqual(required);
  const originalOnly = await replace(cropped, local, url);
  expect(resources(originalOnly)).toEqual(required);
  expect(originalOnly.prompt[0]).toMatchObject({ url: local, previewUrl: url });
  const cached = await replace(originalOnly, url, "~/.editor/remote-resources/preview.png");
  expect(resources(cached)).toEqual(new Set());
  expect(cached.prompt[0]).not.toHaveProperty("previewUrl");
  expect(resources(originalOnly)).toEqual(required);
});

it("未启用同步的库也拒绝缺失清单的闪卡图片", async () => {
  const db = new Database(":memory:");
  try {
    db.exec(schema);
    const prompt = [
      {
        type: "image" as const,
        url: "tau-resource:" + "0".repeat(64),
        children: [{ type: "formatted" as const, text: "" }],
      },
    ];
    await expect(prepareReplicaQuestionInput(db, "flashcards", { prompt })).rejects.toThrow(
      "清单缺失"
    );
  } finally {
    db.close();
  }
});

it("富文本答案保留图片依赖，出处与牌组父级按远端编号重映射，坏契约写入回滚", async () => {
  const left = await open("answer-left");
  const right = await open("answer-right", left.checkpoint());
  right.driver.db.exec(
    "INSERT INTO sqlite_sequence(name,seq) VALUES('flashcard_decks',100),('cards',200)"
  );
  const db = managedReplicaDatabase(left);
  const image = await prepareContentContract("tau.image", {
    type: "image",
    dataVersion: 1,
    kind: "block",
    isVoid: true,
    resources: [{ path: "url", kind: "image", preview: "previewUrl" }],
  });
  const manifest = {
    format: STORAGE_PROTOCOL.format,
    version: STORAGE_PROTOCOL.version,
    name: "resource",
    size: 1,
    chunks: [{ size: 1, sha256: "a".repeat(64) }],
    rootHash: "b".repeat(64),
  };
  manifest.rootHash = bytesHash(rootPayload(manifest));
  const hash = manifest.rootHash;
  const rich = [
    {
      type: "image",
      collabId: "answer-image",
      tauContract: image.id,
      url: "tau-resource:" + hash,
      children: [{ type: "formatted", text: "" }],
    },
  ] as unknown as import("slate").Descendant[];
  const material = await question("rich-answer");
  db.transaction(() => {
    db.prepare("INSERT INTO resource_blobs VALUES(?,?)").run(hash, canonicalJson(manifest));
    const origin = db
      .prepare("INSERT INTO cards(create_time,update_time) VALUES(10,10)")
      .run().lastInsertRowid;
    const parent = FlashcardTable.createDeck(db, { name: "parent" });
    const child = FlashcardTable.createDeck(db, { name: "child", meta: { parentId: parent.id } });
    FlashcardTable.createFlashcard(db, {
      deckId: child.id,
      type: "qa",
      ...material,
      data: {
        answer: "image answer",
        answerRich: rich,
        answerRichContracts: { [image.id]: image.contract },
        sourceAnchor: {
          kind: "entity",
          title: "Origin",
          entityKind: "card",
          entityId: Number(origin),
        },
      },
    });
  })();
  await exchange(left, right);
  const remote = current(right);
  const card = FlashcardTable.getFlashcard(remote.managed, remote.card.id)!;
  const origin = right.driver.db.prepare("SELECT id FROM cards WHERE create_time=10").get() as {
    id: bigint;
  };
  expect(card.data.sourceAnchor).toMatchObject({ kind: "entity", entityId: Number(origin.id) });
  expect(Number(origin.id)).toBeGreaterThan(200);
  const decks = FlashcardTable.listDecks(remote.managed);
  expect(decks.find(deck => deck.name === "child")?.meta?.parentId).toBe(
    decks.find(deck => deck.name === "parent")?.id
  );
  const row = [...new ReplicaRows(right.driver.db, right.profile).inTable("flashcards")][0]!;
  expect(
    Object.values(row.fields)
      .flatMap(field => valueReferences(field.value))
      .some(ref => ref.target.table === "resource_blobs" && ref.required)
  ).toBe(true);
  const local = current(left);
  const before = left.frames();
  expect(() =>
    local.managed.transaction(() =>
      FlashcardTable.updateFlashcard(local.managed, {
        id: local.card.id,
        data: { answerRich: rich, answerRichContracts: {} },
      })
    )()
  ).toThrow("契约");
  expect(left.frames()).toEqual(before);
  expect(FlashcardTable.getFlashcard(local.managed, local.card.id)?.data.answer).toBe(
    "image answer"
  );
});
