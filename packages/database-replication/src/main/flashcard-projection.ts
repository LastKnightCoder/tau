import { diagnoseReplicaDatabase } from "../diagnostics";
import type Database from "better-sqlite3";
import rebaseScheduleSql from "@tau/db-schema/src/flashcard-schedule-rebase.sql?raw";
import {
  extractCardSrs,
  normalizeScheduleConfig,
  scheduleCardReview,
  type FlashcardSrsState,
} from "@tau/shared/flashcard-schedule";
import seedScheduleSql from "@tau/db-schema/src/flashcard-schedule-seed.sql?raw";
import { mainReplicaMaterial } from "./registration";
import {
  canonicalJson,
  compareStamp,
  compareText,
  nativeValue,
  readObject,
  sqlValue,
  referenceKey,
  type LogicalRow,
  type ReplicationProfile,
} from "@tau/db-schema/replication";
import {
  fsrsElapsedDays,
  fsrsGradeOf,
  fsrsIntervalMs,
  fsrsSchedule,
  fsrsStatusAfter,
} from "@tau/shared/fsrs-schedule";
import type { CapturedRow, NativeScalar } from "../driver";
import { ReplicaRows } from "../rows";
import type { ReplicaProjectionScope, ReplicaProjector } from "../projections";

interface Seed {
  version: 1 | 2;
  srs?: FlashcardSrsState;
  dueTime: number;
  lastReviewTime: number | null;
  reviewCount: number;
  stability: number | null;
  difficulty: number | null;
  status: "new" | "learning" | "review";
}
const integer = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);
export function readFlashcardScheduleSeed(raw: unknown): Seed {
  if (typeof raw !== "string") throw new Error("闪卡尚未准备共同排期起点，原进度保留");
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object") throw new Error("闪卡排期起点无效");
  const seed = value as Partial<Seed>;
  if (
    ![1, 2].includes(Number(seed.version)) ||
    !integer(seed.dueTime) ||
    (seed.lastReviewTime !== null && !integer(seed.lastReviewTime)) ||
    !integer(seed.reviewCount) ||
    seed.reviewCount < 0 ||
    !["new", "learning", "review"].includes(String(seed.status)) ||
    [seed.stability, seed.difficulty].some(
      value => value !== null && (typeof value !== "number" || !Number.isFinite(value) || value < 0)
    )
  )
    throw new Error("闪卡排期起点版本或数值无效，原进度保留");
  return seed as Seed;
}
/** 初次基线只把现有排期封为共同起点，不重放无法证明算法版本的旧评分。 */
export function prepareLegacyFlashcardSchedules(db: Database.Database, check: () => void): void {
  if (mainReplicaMaterial(db)) throw new Error("已有复制材料需显式迁移，不能重新准备闪卡起点");
  const read = db
    .prepare("SELECT id FROM flashcards WHERE schedule_seed IS NULL ORDER BY id LIMIT 64")
    .safeIntegers(true);
  const seed = db.prepare(seedScheduleSql);
  while (true) {
    check();
    const rows = read.all() as { id: bigint }[];
    if (!rows.length) break;
    db.transaction(() => {
      for (const row of rows) {
        if (
          db
            .prepare(
              "SELECT 1 FROM flashcard_reviews WHERE card_id=? AND schedule_version IS NOT NULL LIMIT 1"
            )
            .get(row.id)
        )
          throw new Error(
            `REPLICA_LEGACY_MATERIAL: 闪卡 ${row.id} 有版本评分但缺共同起点，原记录保留`
          );
        seed.run(row.id);
        readFlashcardScheduleSeed(
          db.prepare("SELECT schedule_seed FROM flashcards WHERE id=?").pluck().get(row.id)
        );
      }
      check();
    })();
  }
  for (const { id } of db
    .prepare(
      "SELECT id FROM flashcards WHERE json_extract(schedule_seed,'$.version')=2 OR EXISTS(SELECT 1 FROM flashcard_reviews r WHERE r.card_id=flashcards.id AND r.schedule_version=2)"
    )
    .safeIntegers(true)
    .all() as { id: bigint }[]) {
    check();
    db.prepare(rebaseScheduleSql).run(id);
  }
}

type Review = {
  card_id: bigint;
  rating: string;
  review_time: bigint;
  schedule_version: bigint | null;
  schedule_context: string | null;
  row: LogicalRow;
};

function reviewInput(review: Omit<Review, "row">) {
  const time = Number(review.review_time);
  if (!integer(time)) throw new Error("闪卡评分时间超过范围");
  const rating = review.rating;
  if (rating !== "hard" && rating !== "struggle" && rating !== "normal" && rating !== "easy")
    throw new Error("闪卡评分无效");
  if (review.schedule_version === 1n) return { time, rating } as const;
  if (typeof review.schedule_context !== "string") throw new Error("闪卡评分缺少调度上下文");
  const context = readObject(JSON.parse(review.schedule_context));
  if (
    !integer(context.cardId) ||
    typeof context.timeZone !== "string" ||
    !context.config ||
    typeof context.config !== "object"
  )
    throw new Error("闪卡评分调度上下文无效");
  const config = normalizeScheduleConfig(context.config);
  if (canonicalJson(config) !== canonicalJson(context.config))
    throw new Error("闪卡评分调度配置无效");
  return {
    time,
    rating,
    context: { cardId: context.cardId, timeZone: context.timeZone, config },
  } as const;
}

/** 当前排期由完整保留的评分按逻辑版本重算，原评分结果仍作为来源快照保全。 */
export function flashcardReplicaProjection(
  db: Database.Database,
  profile: ReplicationProfile,
  scope?: ReplicaProjectionScope
): ReplicaProjector {
  const inputs = new Map(
    ["flashcards", "flashcard_reviews", "flashcard_references"].map(name => {
      const table = profile.tables.find(table => table.name === name);
      const id = table?.columns.findIndex(column => column.name === "id") ?? -1;
      const owner =
        name === "flashcards"
          ? id
          : (table?.columns.findIndex(column => column.name === "card_id") ?? -1);
      if (id < 0 || owner < 0) throw new Error("闪卡排期投影缺少完整事实声明");
      const current =
        name === "flashcards"
          ? undefined
          : db.prepare(`SELECT card_id FROM ${name} WHERE id=?`).safeIntegers(true).pluck();
      return [name, { id, owner, current }] as const;
    })
  );
  const targets = (changes: readonly CapturedRow[]) => {
    const ids = new Set<bigint>();
    for (const change of changes) {
      const input = inputs.get(change.table);
      if (!input) continue;
      const before = change.oldValues[input.owner],
        after = change.newValues[input.owner];
      if (typeof before === "bigint") ids.add(before);
      if (typeof after === "bigint") ids.add(after);
      // Session 省略未改写的 card_id。标题或评分内容单独更新时从本机键补齐。
      if (before === undefined && after === undefined) {
        const id = change.oldValues[input.id] ?? change.newValues[input.id];
        if (typeof id !== "bigint" || !input.current) return;
        const card = input.current.get(id);
        if (typeof card !== "bigint") return;
        ids.add(card);
      } else if (typeof before !== "bigint" && typeof after !== "bigint") return;
    }
    return ids;
  };
  const reviewIds = db
    .prepare("SELECT id FROM flashcard_reviews WHERE card_id=? AND schedule_version IS NOT NULL")
    .safeIntegers(true)
    .pluck();
  const readCard = db
    .prepare("SELECT id,schedule_seed,suspended FROM flashcards WHERE id=?")
    .safeIntegers(true);
  type Card = { id: bigint; schedule_seed: string | null; suspended: bigint };
  const readReview = db
    .prepare(
      "SELECT card_id,rating,review_time,schedule_version,schedule_context FROM flashcard_reviews WHERE id=?"
    )
    .safeIntegers(true);
  const versionedReview = (id: NativeScalar) => {
    const value = readReview.get(id) as Omit<Review, "row"> | undefined;
    if (!value) throw new Error("闪卡评分事实未物化");
    if (value.schedule_version === null) return;
    if (value.schedule_version !== 1n && value.schedule_version !== 2n)
      throw new Error("闪卡评分算法版本不兼容，原输入保留");
    return value;
  };
  return {
    localInputs: [],
    tables: ["flashcards"],
    validateQueued(changes) {
      for (const change of changes) {
        if (change.operation === "delete") continue;
        const input = inputs.get(change.table);
        if (!input || change.table === "flashcard_references") continue;
        // SQLite Session 的 UPDATE 省略未改字段，按主键读取同一事务的完整后值。
        const id = change.newValues[input.id] ?? change.oldValues[input.id];
        if (typeof id !== "bigint") throw new Error("闪卡排期缺少本机地址");
        if (change.table === "flashcards") {
          const card = readCard.get(id) as Card | undefined;
          readFlashcardScheduleSeed(card?.schedule_seed);
        } else {
          const review = versionedReview(id);
          if (!review) continue;
          const { time, context } = reviewInput(review);
          if (context?.timeZone)
            new Intl.DateTimeFormat("en-US", { timeZone: context.timeZone }).format(time);
        }
      }
    },
    apply(changes) {
      const queued = scope?.input?.()?.queued;
      if (queued) {
        // 排期起点与评分的先后由逻辑版本决定，排队期间保留业务事务的即时结果。
        for (const change of changes ?? []) if (inputs.has(change.table)) queued.defer(change);
        return [];
      }
      const ids = changes && targets(changes);
      if (ids && !ids.size) return [];
      let recomputed = 0;
      const rows = new ReplicaRows(db, profile);
      function* selected(table: string, keys: Iterable<bigint> | undefined) {
        if (!keys) return yield* rows.inTable(table);
        for (const key of keys) {
          const binding = rows.binding(table, [sqlValue(key)]);
          const row = binding && rows.current(binding.ref);
          if (!row || row.deleted) throw new Error("闪卡排期缺少已物化的逻辑事实");
          yield row;
        }
      }
      const cards = ids
        ? [...ids].flatMap(id => {
            const card = readCard.get(id) as Card | undefined;
            return card ? [card] : [];
          })
        : (db
            .prepare("SELECT id,schedule_seed,suspended FROM flashcards")
            .safeIntegers(true)
            .all() as Card[]);
      const reviews = new Map<bigint, Review[]>();
      const keys = ids && cards.flatMap(card => reviewIds.all(card.id) as bigint[]);
      for (const row of selected("flashcard_reviews", keys)) {
        if (row.deleted) continue;
        const key = rows.byReference(row.ref)?.local;
        if (!key || key.length !== 1) throw new Error("闪卡评分缺少稳定本机地址");
        const value = versionedReview(nativeValue(key[0]));
        if (!value) continue;
        const list = reviews.get(value.card_id) ?? [];
        list.push({ ...value, row });
        reviews.set(value.card_id, list);
      }
      const seedField = profile.tables
        .find(table => table.name === "flashcards")
        ?.fields.find(field => field.columns.includes("schedule_seed"));
      if (!seedField) throw new Error("闪卡共同起点声明缺失");
      const seedStamps = new Map<bigint, import("@tau/db-schema/replication").Stamp>();
      for (const row of selected("flashcards", ids && cards.map(card => card.id))) {
        if (row.deleted) continue;
        const address = rows.byReference(row.ref)?.local;
        const stamp = row.fields[seedField.id]?.stamp;
        if (address?.length === 1 && stamp)
          seedStamps.set(BigInt(String(nativeValue(address[0]))), stamp);
      }
      const update = db.prepare(
        "UPDATE flashcards SET due_time=?,last_review_time=?,review_count=?,memory_stability=?,memory_difficulty=?,status=?,reference_summary=?,schedule_srs=? WHERE id=? AND (due_time IS NOT ? OR last_review_time IS NOT ? OR review_count IS NOT ? OR memory_stability IS NOT ? OR memory_difficulty IS NOT ? OR status IS NOT ? OR reference_summary IS NOT ? OR schedule_srs IS NOT ?)"
      );
      let changed = false;
      for (const card of cards) {
        const seed = readFlashcardScheduleSeed(card.schedule_seed);
        let due = seed.dueTime,
          last = seed.lastReviewTime,
          count = seed.reviewCount,
          stability = seed.stability,
          difficulty = seed.difficulty,
          status = seed.status;
        let srs = extractCardSrs({ srs: seed.srs });
        let projectedSrs = seed.srs !== undefined;
        const ordered = (reviews.get(card.id) ?? []).filter(review => {
          if (seed.version !== 2) return true;
          const stamp = seedStamps.get(card.id);
          if (!stamp) throw new Error("闪卡重置起点缺少逻辑版本");
          return (
            review.row.lifecycle.clock !== "0" && compareStamp(review.row.lifecycle, stamp) > 0
          );
        });
        ordered.sort(
          (left, right) =>
            compareStamp(left.row.lifecycle, right.row.lifecycle) ||
            (left.row.lifecycle.clock === "0" && left.review_time !== right.review_time
              ? left.review_time < right.review_time
                ? -1
                : 1
              : 0) ||
            compareText(referenceKey(left.row.ref), referenceKey(right.row.ref))
        );
        for (const review of ordered) {
          const { time, rating, context } = reviewInput(review);
          recomputed++;
          if (context) {
            const outcome = scheduleCardReview(
              {
                id: context.cardId,
                status,
                reviewCount: count,
                memoryStability: stability,
                memoryDifficulty: difficulty,
                lastReviewTime: last,
                srs,
              },
              rating,
              time,
              context.config,
              context.timeZone
            );
            due = outcome.dueTime;
            last = time;
            count++;
            stability = outcome.stability;
            difficulty = outcome.difficulty;
            status = outcome.status;
            srs = outcome.srs;
            projectedSrs = true;
          } else {
            const next = fsrsSchedule(
              stability !== null && difficulty !== null ? { stability, difficulty } : null,
              fsrsElapsedDays(last, time),
              fsrsGradeOf(rating)
            );
            due = time + fsrsIntervalMs(next.intervalDays);
            last = time;
            count++;
            stability = next.stability;
            difficulty = next.difficulty;
            status = fsrsStatusAfter(next.intervalDays);
          }
          if (
            !integer(due) ||
            !integer(count) ||
            !Number.isFinite(stability) ||
            !Number.isFinite(difficulty)
          )
            throw new Error("闪卡重算排期超过范围");
        }
        const titles = db
          .prepare(
            "SELECT title FROM flashcard_references WHERE card_id=? ORDER BY update_time DESC,title COLLATE BINARY,create_time LIMIT 3"
          )
          .pluck()
          .all(card.id) as string[];
        const state = [
          BigInt(due),
          last === null ? null : BigInt(last),
          BigInt(count),
          stability,
          difficulty,
          card.suspended === 1n ? "suspended" : status,
          titles.join(" · ") || null,
          projectedSrs ? canonicalJson({ learning: srs.learning, lapses: srs.lapses }) : null,
        ] as const;
        changed = Boolean(update.run(...state, card.id, ...state).changes) || changed;
      }
      if (recomputed)
        diagnoseReplicaDatabase(db, "plan", "prepared", {
          fsrs: recomputed,
          tables: ["flashcards"],
        });
      return changed ? ["flashcards"] : [];
    },
  };
}
