import {
  buildTodayPlan,
  didTriggerLeech,
  extractCardSrs,
  isCardBuried,
  resolveDeckSchedule,
  scheduleCardReview,
  type FlashcardRatingKey,
  type FlashcardScheduleConfig,
  type FlashcardTodayUsage,
  type PlanCardLike,
  type PlanDeckLike,
} from "@tau/shared/flashcard-schedule";
import type { PluginContext } from "./contract";
import { PluginConflictError } from "./errors";
import type {
  PluginFlashcard,
  PluginFlashcardProgress,
  PluginFlashcardQuery,
  PluginFlashcardRating,
} from "./flashcards";
import type { FlashcardsAdapter } from "./host";
import { PluginPermissionError } from "./permissions";

type ReviewCard = Omit<PluginFlashcard, "revision" | "references"> & { reviewRevision?: string };
type ReviewMethods = Pick<
  FlashcardsAdapter,
  "getCard" | "listCards" | "getReviewQueue" | "previewReview" | "submitReview" | "undoReview"
>;

interface ReviewSource<Undo> {
  cards(
    context: PluginContext,
    query: PluginFlashcardQuery & { cardIds?: number[] }
  ): Promise<ReviewCard[]>;
  schedule(
    context: PluginContext
  ): Promise<{ decks: PlanDeckLike[]; config: FlashcardScheduleConfig }>;
  candidates(
    context: PluginContext,
    now: number
  ): Promise<{ cards: PlanCardLike[]; usage: FlashcardTodayUsage }>;
  submit(
    context: PluginContext,
    input: {
      cardId: number;
      deckId: number;
      rating: FlashcardRatingKey;
      expectedRevision: string;
    }
  ): Promise<
    | (ReviewCard & {
        undo: Undo;
        isInSessionStep: boolean;
        leechTriggered?: boolean;
        leechAutoSuspended?: boolean;
        buriedSiblingIds?: number[];
      })
    | null
  >;
  undo(context: PluginContext, receipt: Undo, expectedRevision: string): Promise<ReviewCard | null>;
  changed(): void;
}

const ratings = { again: "hard", hard: "struggle", good: "normal", easy: "easy" } as const;

function positive(value: number) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("闪卡编号或数量无效");
  return value;
}

function queryOptions(options: PluginFlashcardQuery) {
  if (!options || typeof options !== "object" || Array.isArray(options))
    throw new Error("闪卡查询条件无效");
  const { deckId, limit } = options;
  if (deckId !== undefined) positive(deckId);
  if (limit !== undefined) positive(limit);
  return { deckId, limit };
}

function progress(card: ReviewCard): PluginFlashcardProgress {
  const {
    reviewRevision,
    status,
    dueTime,
    lastReviewTime,
    reviewCount,
    memoryStability,
    memoryDifficulty,
  } = card;
  if (!reviewRevision) throw new Error("缺少闪卡修订");
  return {
    revision: reviewRevision,
    status,
    dueTime,
    lastReviewTime,
    reviewCount,
    memoryStability,
    memoryDifficulty,
  };
}

// 只交付题目本身，不透传来源正文、内部排期标记和撤销快照。
function publicCard(card: ReviewCard): PluginFlashcard {
  const { id, deckId, type, prompt, promptContracts, detail, detailContracts, tags, difficulty } =
    card;
  const {
    options,
    blanks,
    answer,
    answerRich,
    answerRichContracts,
    booleanAnswer,
    explanation,
    explanationRich,
    explanationRichContracts,
    hint,
    referenceNotes,
    clozeGroup,
  } = card.data;
  return {
    id,
    deckId,
    type,
    prompt,
    promptContracts,
    detail,
    detailContracts,
    tags,
    difficulty,
    data: {
      options,
      blanks,
      answer,
      answerRich,
      answerRichContracts,
      booleanAnswer,
      explanation,
      explanationRich,
      explanationRichContracts,
      hint,
      referenceNotes,
      clozeGroup,
    },
    ...progress(card),
  };
}

async function write<T>(context: PluginContext, commit: () => Promise<T | null>): Promise<T> {
  if ((await context.permissions.query("flashcards:review")) !== "granted")
    throw new PluginPermissionError("flashcards:review", "denied");
  context.signal.throwIfAborted();
  try {
    const result = await commit();
    if (!result) throw new PluginConflictError("闪卡已删除");
    return result;
  } catch (error) {
    if (/FLASHCARD_(CONFLICT|UNDO_STALE|NOT_FOUND)/.test(String(error)))
      throw new PluginConflictError("闪卡或评分已变化，请重新读取");
    throw error;
  }
}

export function createFlashcardReviewAdapter<Undo>(source: ReviewSource<Undo>): ReviewMethods {
  const receipts = new WeakMap<
    PluginContext,
    Map<number, { token: string; undo: Undo; revision: string }>
  >();
  const find = async (context: PluginContext, id: number) =>
    (await source.cards(context, { cardIds: [positive(id)] }))[0] ?? null;
  const reviewable = async (context: PluginContext, id: number) => {
    const card = await find(context, id);
    if (!card || card.status === "suspended") throw new PluginConflictError("闪卡不存在或已暂停");
    return card;
  };
  return {
    async listCards(context, options = {}) {
      const query = queryOptions(options);
      const { statuses, tag, search } = options;
      if (
        statuses !== undefined &&
        (!Array.isArray(statuses) ||
          !statuses.every(status => ["new", "learning", "review", "suspended"].includes(status)))
      )
        throw new Error("闪卡状态无效");
      if ([tag, search].some(value => value !== undefined && typeof value !== "string"))
        throw new Error("闪卡查询条件无效");
      return (await source.cards(context, { ...query, statuses, tag, search })).map(publicCard);
    },
    async getCard(context, id) {
      const card = await find(context, id);
      return card && publicCard(card);
    },
    async getReviewQueue(context, options = {}) {
      const { deckId, limit } = queryOptions(options);
      const now = Date.now();
      const [{ decks, config }, { cards, usage }] = await Promise.all([
        source.schedule(context),
        source.candidates(context, now),
      ]);
      const plan = buildTodayPlan(cards, decks, usage, config, now);
      const ids = (
        deckId === undefined ? plan.queueIds : (plan.bySubtree.get(deckId)?.queueIds ?? [])
      ).slice(0, limit);
      if (!ids.length) return [];
      const loaded = await source.cards(context, { cardIds: ids });
      const byId = new Map(loaded.map(card => [card.id, card]));
      return ids.flatMap(id => {
        const card = byId.get(id);
        return card && card.status !== "suspended" && !isCardBuried(card, now)
          ? [publicCard(card)]
          : [];
      });
    },
    async previewReview(context, id) {
      const [card, { decks, config }] = await Promise.all([
        reviewable(context, id),
        source.schedule(context),
      ]);
      const schedule = resolveDeckSchedule(
        config,
        decks.find(deck => deck.id === card.deckId)?.meta
      );
      const srs = extractCardSrs(card.data);
      const now = Date.now();
      const preview = (rating: PluginFlashcardRating) => {
        const next = scheduleCardReview({ ...card, srs }, ratings[rating], now, schedule);
        const suspended =
          rating === "again" &&
          schedule.leechAction === "suspend" &&
          didTriggerLeech(srs.lapses, next.srs.lapses, schedule.leechThreshold);
        return {
          dueTime: next.dueTime,
          intervalMs: next.intervalMs,
          isInSessionStep: !suspended && next.isInSessionStep,
        };
      };
      return {
        again: preview("again"),
        hard: preview("hard"),
        good: preview("good"),
        easy: preview("easy"),
      };
    },
    async submitReview(context, input) {
      const { cardId, rating, expectedRevision } = input;
      if (typeof rating !== "string" || !Object.hasOwn(ratings, rating))
        throw new Error("闪卡评分无效");
      const card = await reviewable(context, cardId);
      const { revision } = progress(card);
      if (expectedRevision !== undefined && expectedRevision !== revision)
        throw new PluginConflictError();
      const undoToken = cardId + "." + crypto.randomUUID();
      const result = await write(context, () =>
        source.submit(context, {
          cardId,
          deckId: card.deckId,
          rating: ratings[rating],
          expectedRevision: revision,
        })
      );
      const state = progress(result);
      const entries = receipts.get(context) ?? new Map();
      entries.set(cardId, { token: undoToken, undo: result.undo, revision: state.revision });
      receipts.set(context, entries);
      source.changed();
      return {
        cardId,
        ...state,
        undoToken,
        isInSessionStep: result.isInSessionStep,
        leechTriggered: result.leechTriggered ?? false,
        leechAutoSuspended: result.leechAutoSuspended ?? false,
        buriedSiblingIds: result.buriedSiblingIds ?? [],
      };
    },
    async undoReview(context, token) {
      const entries = receipts.get(context);
      const id = typeof token === "string" ? Number(token.split(".", 1)[0]) : NaN;
      const entry = entries?.get(id);
      if (!entry || entry.token !== token) throw new PluginConflictError("撤销凭据无效或已过期");
      const card = await write(context, () => source.undo(context, entry.undo, entry.revision));
      if (entries?.get(id) === entry) entries.delete(id);
      source.changed();
      return progress(card);
    },
  };
}
