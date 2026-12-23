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
  space.append(next, [...next, added], added);
  expect(near()).toEqual(["edge", "long", "added"]);
  space.update(initial);
  expect(near()).toEqual(["long", "edge", "middle"]);
  expect(space.get("added")).toBeUndefined();
});
