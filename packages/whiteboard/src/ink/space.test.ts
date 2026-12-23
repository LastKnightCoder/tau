import { expect, it } from "vitest";
import type { WhiteboardElementSnapshot } from "@tau/collaboration";
import { InkSpace } from "./space";

function stroke(id: string, x: number, width: number): WhiteboardElementSnapshot {
  return {
    id,
    type: "handwrite",
    contractId: "pen",
    geometry: { x, y: -5, width, height: 10, rotation: 0 },
    style: {},
    data: {},
    children: [],
    fieldBindings: { data: {} },
  };
}

it("跨格长笔只命中一次，移动、重排和撤销后按当前层序命中，不提前拟合", () => {
  const space = new InkSpace(() => {
    throw Error("只查外框时不应构建轮廓");
  });
  const long = stroke("long", -100000, 200000),
    edge = stroke("edge", -1024, 512),
    middle = stroke("middle", -520, 1100);
  const initial = [long, edge, middle];
  const range = { minX: -512, maxX: 517, minY: -1, maxY: 1 };
  const near = () => space.query(range).map(t => t.node.id);
  space.update(initial);
  expect(near()).toEqual(["long", "edge", "middle"]);
  const moved = stroke("middle", 900, 50);
  const next = [edge, moved, long];
  space.update(next);
  expect(near()).toEqual(["edge", "long"]);
  expect(space.query({ ...range, minX: 901, maxX: 902 }).map(t => t.node.id)).toEqual([
    "middle",
    "long",
  ]);
  const added = stroke("added", 0, 10);
  const extended = [...next, added];
  space.append(next, extended, added);
  expect(near()).toEqual(["edge", "long", "added"]);
  const cut = { ...long, data: { "cut-a": JSON.stringify({ points: [[1, 1]], radius: 2 }) } };
  const erased = [cut, added];
  space.erase(
    extended,
    erased,
    new Map([
      [edge.id, { node: edge, removed: true }],
      [moved.id, { node: moved, removed: true }],
      [long.id, { node: cut, removed: false }],
    ])
  );
  space.append(erased, [...erased, middle], middle);
  expect(near()).toEqual(["long", "added", "middle"]);
  expect(space.get("long")?.node.data).toEqual(cut.data);
  space.update(initial);
  expect(near()).toEqual(["long", "edge", "middle"]);
  expect(space.get("added")).toBeUndefined();
});

it("浏览、圈选和擦除共享笔序，原地续写及未访问区域的删除都能立即命中最新状态", () => {
  const index = new InkSpace(() => {
    throw Error("空间查询不依赖点列");
  });
  const distant = stroke("distant", -5400, 40);
  const edge = stroke("edge", -256, 256);
  const line = stroke("turned", -50, 100);
  const rotated = { ...line, geometry: { ...line.geometry, rotation: 90 } };
  const locked = { ...stroke("locked", 0, 50), style: { "host.whiteboard.locked": true } };
  const remote = stroke("remote", 5800, 40);
  const initial = [distant, edge, rotated, locked, remote];
  const crossing = { minX: 0, maxX: 1, minY: 0, maxY: 1 };
  const ids = (use: "browse" | "edit") => index.query(crossing, use).map(t => t.node.id);
  index.update(initial);
  expect(ids("browse")).toEqual(["edge", "turned"]);
  expect(index.query({ ...crossing, minY: 44, maxY: 45 }, "browse").map(t => t.node.id)).toEqual([
    "turned",
  ]);
  expect(ids("edit")).toEqual(["edge", "turned"]);
  const fresh = stroke("fresh", 0, 10);
  const extended = [...initial, fresh];
  index.append(initial, extended, fresh);
  expect(ids("edit")).toEqual(["edge", "turned", "fresh"]);
  const after = [distant, rotated, locked, fresh];
  index.erase(
    extended,
    after,
    new Map([
      ["edge", { node: edge, removed: true }],
      ["remote", { node: remote, removed: true }],
    ])
  );
  const requested = new Set(["fresh", "locked", "remote", "distant"]);
  expect(index.selected(requested).map(t => t.node.id)).toEqual(["distant", "fresh"]);
  expect(index.selected(requested, "input").map(t => t.node.id)).toEqual(["fresh", "distant"]);
  expect(ids("browse")).toEqual(["turned", "fresh"]);
  expect(index.query({ minX: 5799, maxX: 5900, minY: 0, maxY: 1 }, "edit")).toEqual([]);
  index.update(initial);
  expect(index.selected(requested).map(t => t.node.id)).toEqual(["distant", "remote"]);
  expect(ids("edit")).toEqual(["edge", "turned"]);
});
