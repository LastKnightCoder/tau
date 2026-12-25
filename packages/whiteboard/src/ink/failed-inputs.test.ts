import { expect, it, vi } from "vitest";
import { failedInputs } from "./failed-inputs";
import type { InkInput } from "./model";

function stroke(id: string): InkInput {
  return {
    id,
    tool: "pen",
    style: { color: "neutral", width: 3, opacity: 1, response: 1 },
    pen: true,
    origin: [0, 0],
    page: "page",
    rows: [1, 2, 0.5, 0],
  };
}

// 分屏同一帧失败的两笔曾相互覆盖。重试期间还能收到原生视图迟到的抬笔。
it("只移除已确认的笔，保留另一视图和切页后到达的失败笔", () => {
  const original = failedInputs("personal", "page");
  const other = failedInputs("personal", "page");
  const unsubscribe = original.subscribe(() => undefined);
  original.append(stroke("a"));
  other.append(stroke("b"));
  unsubscribe();
  original.append(stroke("c"));
  other.remove(new Set(["a"]));
  const reopened = failedInputs("personal", "page");
  expect(reopened.current().drafts).toEqual([stroke("b"), stroke("c")]);
  expect(failedInputs("room", "page").current().drafts).toEqual([]);
  expect(failedInputs("personal", "other-page").current().drafts).toEqual([]);
  reopened.remove(new Set(["b", "c"]));
});

it("临时存储写满时切回原页仍能取回笔迹，移除失败也不会重新认领旧稿", () => {
  const queue = failedInputs("full", "page");
  queue.append(stroke("a"));
  const storage = window.sessionStorage;
  vi.stubGlobal("sessionStorage", {
    getItem: storage.getItem.bind(storage),
    setItem() {
      throw new Error("full");
    },
    removeItem() {
      throw new Error("read-only");
    },
  });
  try {
    queue.append(stroke("b"));
    const reopened = failedInputs("full", "page");
    expect(reopened.current().volatile).toBe(true);
    expect(reopened.current().drafts).toEqual([stroke("a"), stroke("b")]);
    reopened.remove(new Set(["a", "b"]));
    expect(failedInputs("full", "page").current().drafts).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
    queue.remove(new Set(["a", "b"]));
  }
});
