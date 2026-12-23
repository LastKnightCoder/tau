import type { InkBrush } from "@tau/ink";
import type { WhiteboardModel, WhiteboardModelCommand } from "@tau/collaboration";
import { InkBlockWriter, type prepareBuiltinWhiteboardTypes } from "@tau/whiteboard/contracts";

export function seedInk(
  model: WhiteboardModel,
  schema: Awaited<ReturnType<typeof prepareBuiltinWhiteboardTypes>>,
  size: number,
  screens = 1,
  blocked = false,
  pen?: InkBrush,
  sealed?: import("./resources").SeedBlock[],
  samples = 64
) {
  const ink = schema.types.handwrite.contractId;
  const segment = schema.types["host.whiteboard.stroke-segment"].contractId;
  const writer = blocked ? new InkBlockWriter(schema.types) : undefined;
  const prepared = schema.prepared.filter(
    entry =>
      entry.id === ink ||
      entry.id === segment ||
      (blocked && entry.id === schema.types["host.whiteboard.ink-block"].contractId)
  );
  let tail: string | undefined;
  model.submit([{ type: "create_page", id: "p", title: "手写压测" }], null, prepared);
  let commands: WhiteboardModelCommand[] = [];
  for (let index = 0; index < size; index++) {
    const id = "ink-" + index;
    const x = 45 + ((index * 73) % 770),
      y = 75 + ((index * 47) % 495) + Math.floor((index * screens) / size) * 800;
    const geometry = { x, y, width: Math.ceil(samples * 1.8) + 4, height: 48, rotation: 0 };
    const points = Array.from({ length: samples }, (_, i) => ({
      x: x + i * 1.8,
      y: y + 24 + 20 * Math.sin(i / 6 + index),
      pressure: 0.5,
    }));
    const style = {
      themeColorId: "neutral",
      opacity: 1,
      size: 8,
      thinning: 0.6,
      smoothing: 0.5,
      streamline: 0.5,
      simulatePressure: true,
      startCap: true,
      endCap: true,
    };
    if (writer) {
      const entry = writer.append("p", tail, {
        key: id,
        geometry,
        style,
        brush: pen
          ? { version: 1, tool: "pen", pen: true, count: points.length, brush: { ...pen } }
          : null,
        rows: pen
          ? points.flatMap((p, k) => [
              p.x - x,
              p.y - points[0].y,
              Math.round(1024 * (0.1 + 0.8 * Math.sin((k * Math.PI) / (samples - 1)))) / 1024,
              (k * 1000) / 240,
            ])
          : points.flatMap(p => [p.x, p.y, p.pressure]),
      });
      tail = entry.id;
      const block = commands.at(-1);
      if (entry.command.type === "set_data" && block?.type === "create" && block.id === tail) {
        block.data = { ...block.data, ...entry.command.patch };
      } else commands.push(entry.command);
      if ((!sealed && commands.length >= 10) || index === size - 1) {
        if (sealed)
          for (const command of commands) {
            if (command.type !== "create") throw Error("待封装的笔迹块不完整");
            sealed.push(command);
          }
        else model.submit(commands, null);
        commands = [];
      }
      continue;
    }
    commands.push(
      {
        type: "create",
        id,
        contractId: ink,
        parent: { kind: "page", id: "p" },
        geometry,
        data: { segmented: true, points: [], outline: [] },
      },
      {
        type: "set_node",
        id,
        patch: {
          name: "手写",
          style,
        },
      },
      {
        type: "create",
        contractId: segment,
        parent: { kind: "element", id },
        geometry,
        data: { points },
      }
    );
    if (commands.length >= 96 || index === size - 1) {
      model.submit(commands, null);
      commands = [];
    }
  }
}
