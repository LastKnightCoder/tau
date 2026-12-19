import type { Descendant } from "slate";
import Database from "better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import schema from "@tau/db-schema/schema/main.sql?raw";
import { DEFAULT_CARD_CONTENT } from "@/constants/card";
import CardTable from "../tables/card";
import ContentTable from "../tables/content";

vi.mock("../tables/fts", () => ({ default: { removeIndexByIdAndType: vi.fn() } }));
vi.mock("../tables/vec-document", () => ({ default: { removeIndexByIdAndType: vi.fn() } }));

let db: Database.Database;
beforeEach(() => {
  db = new Database(":memory:");
  db.exec(schema);
});
afterEach(() => db.close());

function createEmptyCard() {
  const card = CardTable.createCard(db, {
    content: DEFAULT_CARD_CONTENT,
    tags: [],
    count: 0,
    isTop: false,
  });
  const content = ContentTable.getContentById(db, card.contentId);
  if (!content) throw new Error("正文缺失");
  return {
    id: card.id,
    expectedCardCreatedAt: card.create_time,
    expectedContentId: content.id,
    expectedContentCreatedAt: content.createTime,
  };
}

it("快捷卡片清理逐项核对宿主和正文身份，重复清理不影响其他卡片", () => {
  const remove = CardTable.getListenEvents()["delete-card"];
  const request = createEmptyCard();
  const other = createEmptyCard();
  for (const field of [
    "expectedCardCreatedAt",
    "expectedContentId",
    "expectedContentCreatedAt",
  ] as const) {
    expect(remove(db, { ...request, [field]: request[field] + 1 })).toBe(0);
    expect(CardTable.getCardById(db, request.id)?.contentId).toBe(request.expectedContentId);
  }
  expect(remove(db, request)).toBe(1);
  expect(remove(db, request)).toBe(0);
  expect(CardTable.getCardById(db, request.id)).toBeNull();
  expect(CardTable.getCardById(db, other.id)?.contentId).toBe(other.expectedContentId);
});

it("空卡检查后另一视图已经写入内容时保留原卡片", () => {
  const request = createEmptyCard();
  const content: Descendant[] = [
    { type: "paragraph", children: [{ type: "formatted", text: "保留" }] },
  ];
  ContentTable.updateContent(db, request.expectedContentId, { content });
  expect(CardTable.getListenEvents()["delete-card"](db, request)).toBe(0);
  expect(CardTable.getCardById(db, request.id)?.content).toEqual(content);
});
