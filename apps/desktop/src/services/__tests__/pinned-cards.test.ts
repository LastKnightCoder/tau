import { beforeEach, describe, expect, it } from "vitest";
import { parseEntityLocation } from "@/entity/locate";
import {
  COLLAPSED_PINNED_HEIGHT,
  MIN_PINNED_HEIGHT,
  MIN_PINNED_WIDTH,
  usePinnedCardsStore,
} from "../pinned-cards";

const VIEWPORT = { width: 1280, height: 800 };

describe("usePinnedCardsStore", () => {
  beforeEach(() => {
    usePinnedCardsStore.getState().clearAll();
  });

  it("按 contentId 去重：连续重复 pin 时展开、置顶，并每次递增定位脉冲与可解析的位置请求", () => {
    const first = usePinnedCardsStore.getState().pin(
      {
        contentId: 101,
        kind: "card",
        refId: 11,
        title: "卡片 A",
        source: "preview",
        originRect: { left: 260, top: 180, width: 380, height: 240 },
      },
      VIEWPORT
    );
    expect(first?.deduplicated).toBe(false);

    usePinnedCardsStore.getState().pin(
      {
        contentId: 102,
        kind: "article",
        refId: 22,
        title: "文章 B",
        source: "search",
      },
      VIEWPORT
    );
    usePinnedCardsStore.getState().toggleCollapse(101, VIEWPORT);

    const dup1 = usePinnedCardsStore.getState().pin(
      {
        contentId: 101,
        kind: "card",
        refId: 11,
        at: { block: 3 },
        source: "search",
      },
      VIEWPORT
    );
    expect(dup1?.deduplicated).toBe(true);

    const dup2 = usePinnedCardsStore.getState().pin(
      {
        contentId: 101,
        kind: "card",
        refId: 11,
        at: { block: 5 },
        source: "search",
      },
      VIEWPORT
    );
    expect(dup2?.deduplicated).toBe(true);

    const cards = usePinnedCardsStore.getState().cards;
    expect(cards).toHaveLength(2);
    const cardA = cards.find(c => c.contentId === 101);
    const cardB = cards.find(c => c.contentId === 102);
    expect(cardA).toBeDefined();
    expect(cardB).toBeDefined();
    if (!cardA || !cardB || !dup1 || !dup2) return;

    expect(cardA.collapsed).toBe(false);
    expect(cardA.zIndex).toBeGreaterThan(cardB.zIndex);
    expect(dup2.card.focusNonce).toBeGreaterThan(dup1.card.focusNonce);
    expect(dup2.card.locationRequestId).not.toBe(dup1.card.locationRequestId);
    expect(parseEntityLocation(dup1.card.at)).toEqual({ block: 3 });
    expect(parseEntityLocation(dup2.card.at)).toEqual({ block: 5 });
  });

  it("忽略无效 contentId 或 refId，不写入非法浮卡", () => {
    expect(
      usePinnedCardsStore.getState().pin({ contentId: 0, kind: "card", refId: 1 }, VIEWPORT)
    ).toBeNull();
    expect(
      usePinnedCardsStore.getState().pin({ contentId: 10, kind: "card", refId: 0 }, VIEWPORT)
    ).toBeNull();
    expect(usePinnedCardsStore.getState().cards).toHaveLength(0);
  });

  it("条件 unpin 校验 createdNonce：旧实例退场回调不能误删同 contentId 的新实例", () => {
    const first = usePinnedCardsStore
      .getState()
      .pin({ contentId: 101, kind: "card", refId: 11, source: "search" }, VIEWPORT);
    expect(first).not.toBeNull();
    if (!first) return;
    const staleNonce = first.card.createdNonce;

    // 模拟 clearAll 后立刻重新钉住同一正文
    usePinnedCardsStore.getState().clearAll();
    const second = usePinnedCardsStore
      .getState()
      .pin({ contentId: 101, kind: "card", refId: 11, source: "search" }, VIEWPORT);
    expect(second).not.toBeNull();
    if (!second) return;
    expect(second.card.createdNonce).not.toBe(staleNonce);

    // 旧动画回调携带旧 createdNonce 调用 unpin，不得删除新卡
    usePinnedCardsStore.getState().unpin(101, staleNonce);
    expect(usePinnedCardsStore.getState().cards).toHaveLength(1);
    expect(usePinnedCardsStore.getState().cards[0].createdNonce).toBe(second.card.createdNonce);

    // 携带正确 createdNonce 才允许删除
    usePinnedCardsStore.getState().unpin(101, second.card.createdNonce);
    expect(usePinnedCardsStore.getState().cards).toHaveLength(0);
  });

  it("同一实例退场期间重新 Pin 递增 focusNonce，旧退场回调不能误删该实例", () => {
    const created = usePinnedCardsStore
      .getState()
      .pin({ contentId: 109, kind: "card", refId: 19, source: "search" }, VIEWPORT);
    expect(created).not.toBeNull();
    if (!created) return;
    const closeToken = {
      createdNonce: created.card.createdNonce,
      focusNonce: created.card.focusNonce,
    };

    // 退场期间用户再次 Pin 同一内容
    const focused = usePinnedCardsStore
      .getState()
      .pin({ contentId: 109, kind: "card", refId: 19, source: "search" }, VIEWPORT);
    expect(focused?.deduplicated).toBe(true);
    expect(focused?.card.focusNonce).toBeGreaterThan(closeToken.focusNonce);

    // 旧动画 onfinish 携带开始关闭时的 (createdNonce, focusNonce) 调用 unpin，必须被拒绝
    usePinnedCardsStore.getState().unpin(109, closeToken);
    expect(usePinnedCardsStore.getState().cards).toHaveLength(1);
  });

  it("重复 Pin 有效浮卡时保留当前正文解析标题，不被旧入口标题覆盖", () => {
    const created = usePinnedCardsStore
      .getState()
      .pin({ contentId: 112, kind: "card", refId: 12, title: "旧链接标题" }, VIEWPORT);
    expect(created).not.toBeNull();
    if (!created) return;

    usePinnedCardsStore.getState().updateTitle(112, "最新正文摘要", created.card.createdNonce);
    usePinnedCardsStore
      .getState()
      .pin({ contentId: 112, kind: "card", refId: 12, title: "旧链接标题" }, VIEWPORT);

    expect(usePinnedCardsStore.getState().cards[0]?.title).toBe("最新正文摘要");
    const store = usePinnedCardsStore.getState();
    store.updateTitle(112, "", created.card.createdNonce);
    store.pin({ contentId: 112, kind: "card", refId: 12, title: "旧链接标题" }, VIEWPORT);
    expect(usePinnedCardsStore.getState().cards[0]?.title).toBe("");
  });

  it("托盘定位失效浮卡不能重新授权或清除正文创建时间", () => {
    const store = usePinnedCardsStore.getState();
    const source = { contentId: 88, kind: "card" as const, refId: 3 };
    store.pin({ ...source, expectedContentCreatedAt: 45 }, VIEWPORT);
    store.markMissing(88, true);
    store.toggleCollapse(88, VIEWPORT);
    store.locate(88, VIEWPORT);
    expect(usePinnedCardsStore.getState().cards[0]).toMatchObject({
      expectedContentCreatedAt: 45,
      missing: true,
      collapsed: false,
    });
    store.pin(source, VIEWPORT);
    expect(usePinnedCardsStore.getState().cards[0].expectedContentCreatedAt).toBe(45);
  });

  it("同宿主失效后重新 Pin 同一宿主，递增 createdNonce 并复位 missing 状态", () => {
    const first = usePinnedCardsStore
      .getState()
      .pin({ contentId: 150, kind: "article", refId: 5, title: "文章" }, VIEWPORT);
    expect(first).not.toBeNull();
    if (!first) return;

    usePinnedCardsStore.getState().markMissing(150, true, first.card.createdNonce);
    const recovered = usePinnedCardsStore
      .getState()
      .pin({ contentId: 150, kind: "article", refId: 5, title: "文章" }, VIEWPORT);
    expect(recovered).not.toBeNull();
    if (!recovered) return;

    expect(recovered.card.missing).toBe(false);
    expect(recovered.card.createdNonce).toBeGreaterThan(first.card.createdNonce);
  });

  it("多宿主共享同一正文时，已失效旧宿主不阻塞新有效宿主重新接管", () => {
    const first = usePinnedCardsStore
      .getState()
      .pin({ contentId: 200, kind: "card", refId: 1, title: "已删卡片" }, VIEWPORT);
    expect(first).not.toBeNull();
    if (!first) return;

    usePinnedCardsStore.getState().markMissing(200, true, first.card.createdNonce);
    const rebound = usePinnedCardsStore
      .getState()
      .pin({ contentId: 200, kind: "project-item", refId: 9, title: "有效项目文档" }, VIEWPORT);
    expect(rebound).not.toBeNull();
    if (!rebound) return;

    expect(rebound.card.kind).toBe("project-item");
    expect(rebound.card.refId).toBe(9);
    expect(rebound.card.missing).toBe(false);
    expect(rebound.card.createdNonce).toBeGreaterThan(first.card.createdNonce);
  });

  it("连续钉住 8 张浮卡时不会在第 7 张起回到第 1 张原坐标完全重叠", () => {
    const coords = new Set<string>();
    for (let i = 1; i <= 8; i++) {
      const created = usePinnedCardsStore
        .getState()
        .pin({ contentId: i, kind: "card", refId: i, source: "search" }, VIEWPORT);
      expect(created).not.toBeNull();
      if (created) coords.add(`${created.card.x},${created.card.y}`);
    }
    expect(coords.size).toBe(8);
  });

  it("拖拽不改变 pinnedIds 引用，且底部折叠条展开时自动收回可视区", () => {
    usePinnedCardsStore
      .getState()
      .pin({ contentId: 10, kind: "card", refId: 10, source: "search" }, VIEWPORT);
    const idsBeforeDrag = usePinnedCardsStore.getState().pinnedIds;

    usePinnedCardsStore.getState().move(10, -500, -100, VIEWPORT);
    expect(usePinnedCardsStore.getState().pinnedIds).toBe(idsBeforeDrag);
    let card = usePinnedCardsStore.getState().cards[0];
    expect(card.x).toBeGreaterThanOrEqual(0);
    expect(card.y).toBeGreaterThanOrEqual(0);

    usePinnedCardsStore.getState().resize(10, 50, 50, VIEWPORT);
    card = usePinnedCardsStore.getState().cards[0];
    expect(card.width).toBe(MIN_PINNED_WIDTH);
    expect(card.height).toBe(MIN_PINNED_HEIGHT);

    // 贴近底边折叠后展开，必须收回视口内避免裁出底边
    usePinnedCardsStore.getState().toggleCollapse(10, VIEWPORT);
    usePinnedCardsStore.getState().move(10, 9999, 9999, VIEWPORT);
    card = usePinnedCardsStore.getState().cards[0];
    expect(card.y).toBeLessThanOrEqual(VIEWPORT.height - COLLAPSED_PINNED_HEIGHT);

    usePinnedCardsStore.getState().toggleCollapse(10, VIEWPORT);
    card = usePinnedCardsStore.getState().cards[0];
    expect(card.collapsed).toBe(false);
    expect(card.y + card.height).toBeLessThanOrEqual(VIEWPORT.height);

    usePinnedCardsStore.getState().clampAllToViewport({ width: 640, height: 480 });
    card = usePinnedCardsStore.getState().cards[0];
    expect(card.x + card.width).toBeLessThanOrEqual(640);
    expect(card.y + card.height).toBeLessThanOrEqual(480);
  });
});
