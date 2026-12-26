// @vitest-environment node
import { expect, it } from "vitest";
import { sqlValue, type SqlValue } from "@tau/db-schema/replication";
import { ReplayFields } from "../upgrade-storage";

function stage(values: SqlValue[], corrupt = false) {
  const storage = new Uint8Array(128 * 1024);
  const fields = new ReplayFields(
    {
      write(bytes, { at }) {
        storage.set(bytes, at);
        return bytes.length;
      },
      read(bytes, { at }) {
        bytes.set(storage.subarray(at, at + bytes.length));
        if (corrupt) bytes[bytes.length >> 1] ^= 1;
        return bytes.length;
      },
      close: () => undefined,
    },
    true
  );
  const stamp = { actor: "a", sequence: "1", clock: "1" };
  fields.stage({
    ref: { table: "notes", key: "1", birth: "a1" },
    deleted: false,
    lifecycle: stamp,
    lifecycleEvent: "a1",
    fields: { content: { stamp, event: "a1", value: { kind: "values", values } } },
  });
  return fields;
}

it("回放暂存的相同字节按原字段类型分别还原，保留二进制与多字节正文", () => {
  const text = "编辑🌱".repeat(8192);
  const bytes = new TextEncoder().encode(text);
  const values = [sqlValue(text), sqlValue(bytes), sqlValue(text)];
  const fields = stage(values);
  const captured = fields.stageRow({
    table: "notes",
    operation: "update",
    indirect: false,
    primaryKey: [true, false],
    oldValues: [1n, bytes],
    newValues: [undefined, text],
  });
  expect(values).toEqual([sqlValue(text), sqlValue(bytes), sqlValue(text)]);
  expect(sqlValue(captured.oldValues[1] ?? null)).toEqual(sqlValue(bytes));
  expect(captured.newValues[1]).toBe(text);
  fields.check();
});

it("临时字段损坏后，即使上层接住读取异常也不能确认本轮升级", () => {
  const values = [sqlValue("offline".repeat(4096))];
  const fields = stage(values, true);
  expect(() => JSON.stringify(values)).toThrow();
  expect(() => fields.check()).toThrow(/REPLICA_CHANGESET_DAMAGED/);
});
