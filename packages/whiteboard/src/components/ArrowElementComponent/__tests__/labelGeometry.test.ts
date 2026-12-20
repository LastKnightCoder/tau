import { describe, expect, it } from "vitest";
import {
  getFallbackLabelAnchor,
  horizontalLabelAnchor,
  diagramLabelAnchor,
  normalizeReadableAngle,
  offsetAnchorAlongNormal,
} from "../labelGeometry";

describe("labelGeometry", () => {
  it("normalizeReadableAngle 应将倒置角度转为可读角度", () => {
    expect(normalizeReadableAngle(170)).toBe(-10);
    expect(normalizeReadableAngle(-170)).toBe(10);
    expect(normalizeReadableAngle(45)).toBe(45);
  });

  it("getFallbackLabelAnchor 应返回路径中点及切线角度", () => {
    const anchor = getFallbackLabelAnchor([
      { x: 0, y: 0 },
      { x: 100, y: 0 },
    ]);

    expect(anchor).not.toBeNull();
    expect(anchor?.x).toBe(50);
    expect(anchor?.y).toBe(0);
    expect(anchor?.angle).toBe(0);
  });

  it("折线中点落在中段时应按该段角度计算", () => {
    const anchor = getFallbackLabelAnchor([
      { x: 0, y: 0 },
      { x: 40, y: 0 },
      { x: 40, y: 80 },
    ]);

    expect(anchor).not.toBeNull();
    expect(anchor?.x).toBe(40);
    expect(anchor?.y).toBe(20);
    expect(anchor?.angle).toBe(90);
  });

  it("指定位置按折线累计长度取点，反向后互补位置仍落在同一点", () => {
    const path = [
      { x: 10, y: 10 },
      { x: 10, y: 40 },
      { x: 80, y: 40 },
    ];
    expect(getFallbackLabelAnchor(path, 0.2)).toMatchObject({ x: 10, y: 30 });
    expect(getFallbackLabelAnchor([...path].reverse(), 0.8)).toMatchObject({ x: 10, y: 30 });
    expect(getFallbackLabelAnchor(path, 1)).toMatchObject({ x: 80, y: 40 });
  });

  it("横排标签优先选放得下文字的水平段，竖直反向时保持在同侧", () => {
    const path = [
      { x: 0, y: 0 },
      { x: 0, y: 200 },
      { x: 100, y: 200 },
    ];
    const label = diagramLabelAnchor(path, 80, 20);
    expect(label).toMatchObject({ x: 50, angle: 0 });
    if (!label) throw new Error("未选中可用的水平线段");
    expect(label.y + 10).toBeLessThan(200);
    for (const angle of [90, -90]) {
      const vertical = horizontalLabelAnchor({ x: 0, y: 40, angle }, 80, 20);
      expect(vertical.angle).toBe(0);
      expect(vertical.x - 40).toBeGreaterThan(0);
    }
  });

  it("offsetAnchorAlongNormal 在 offset 为 0 时返回原锚点", () => {
    const anchor = { x: 10, y: 20, angle: 30 };
    expect(offsetAnchorAlongNormal(anchor, 0)).toEqual(anchor);
  });

  it("offsetAnchorAlongNormal 水平线(angle=0)应向屏幕上方偏移", () => {
    const anchor = { x: 50, y: 0, angle: 0 };
    const result = offsetAnchorAlongNormal(anchor, 10);
    expect(result.x).toBeCloseTo(50);
    expect(result.y).toBeCloseTo(-10);
    expect(result.angle).toBe(0);
  });

  it("offsetAnchorAlongNormal 垂直向下线(angle=90)应向屏幕右侧偏移", () => {
    const anchor = { x: 0, y: 50, angle: 90 };
    const result = offsetAnchorAlongNormal(anchor, 10);
    expect(result.x).toBeCloseTo(10);
    expect(result.y).toBeCloseTo(50);
    expect(result.angle).toBe(90);
  });

  it("offsetAnchorAlongNormal 垂直向上线(angle=-90)应向屏幕左侧偏移", () => {
    const anchor = { x: 0, y: 50, angle: -90 };
    const result = offsetAnchorAlongNormal(anchor, 10);
    expect(result.x).toBeCloseTo(-10);
    expect(result.y).toBeCloseTo(50);
    expect(result.angle).toBe(-90);
  });

  it("offsetAnchorAlongNormal 应保留原角度", () => {
    const anchor = { x: 0, y: 0, angle: 45 };
    const result = offsetAnchorAlongNormal(anchor, 15);
    expect(result.angle).toBe(45);
  });
});
