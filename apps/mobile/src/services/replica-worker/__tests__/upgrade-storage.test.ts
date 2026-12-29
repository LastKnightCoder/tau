// @vitest-environment node
import { expect, it } from "vitest";
import { yjsTextReplicaCodec } from "@tau/collaboration/replication";
import { ReplicaStore, type ReplicaStoreOptions } from "@tau/database-replication/store";
import { WasmReplicaRuntime } from "@tau/database-replication/wasm";
import { sqlValue, type ReplicaCodecs, type SqlValue } from "@tau/db-schema/replication";
import { ReplayFields } from "../upgrade-storage";

function replayFields(fault?: () => "短写" | "损坏" | undefined) {
  const storage = new Uint8Array(128 * 1024);
  let damaged: number | undefined;
  return new ReplayFields(
    {
      write(bytes, { at }) {
        const failure = fault?.();
        if (failure === "短写") return 0;
        if (failure === "损坏") damaged = at;
        storage.set(bytes, at);
        return bytes.length;
      },
      read(bytes, { at }) {
        bytes.set(storage.subarray(at, at + bytes.length));
        if (at === damaged) bytes[bytes.length >> 1] ^= 1;
        return bytes.length;
      },
      close: () => undefined,
    },
    true
  );
}

function stage(values: SqlValue[], corrupt = false) {
  const fields = replayFields(() => (corrupt ? "损坏" : undefined));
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
  const original = sqlValue(bytes);
  const load = fields.stagePages(bytes);
  const first = load();
  expect(sqlValue(first)).toEqual(original);
  first.fill(0);
  expect(sqlValue(load())).toEqual(original);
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

it.each(["短写", "损坏", "OPFS 配额耗尽", "原生空间不足"] as const)(
  "升级回放的只读合并正文暂存%s时保留原件，重开可继续升级",
  async fault => {
    const runtime = await WasmReplicaRuntime.create();
    let driver = runtime.open();
    const identity = { source: "merge-replay", epoch: "epoch", actor: "phone" };
    const policies = { notes: { codecs: { body: "yjs-text@2" } } };
    const codecs: ReplicaCodecs = {
      "yjs-text@2": {
        ...yjsTextReplicaCodec,
        merge(left, right) {
          const merged = yjsTextReplicaCodec.merge(left, right);
          if (merged.kind === "values") Object.freeze(merged.values);
          return Object.freeze(merged);
        },
      },
    };
    const open = (options?: ReplicaStoreOptions) =>
      ReplicaStore.open(driver, identity, policies, undefined, undefined, codecs, options);
    const reopen = () => {
      const image = driver.db.serialize();
      driver.close();
      driver = runtime.open(image);
    };
    const baseline = "一段原文🌱".repeat(4096);
    const intermediate = baseline + "初次编辑";
    const final = intermediate + "再次编辑";
    try {
      driver.db.exec("CREATE TABLE notes(id INTEGER PRIMARY KEY AUTOINCREMENT,body TEXT NOT NULL)");
      driver.db.prepare("INSERT INTO notes(body) VALUES(?)").run(baseline);
      const old = await open();
      const previous = old.profile;
      old.write(db => db.prepare("UPDATE notes SET body=?").run(intermediate));
      old.write(db => db.prepare("UPDATE notes SET body=?").run(final));
      old.close({ keepDatabase: true });
      driver.db.exec("ALTER TABLE notes ADD COLUMN title TEXT");
      const profile = () =>
        driver.db.prepare("SELECT profile_hash FROM replica_state").pluck().get();
      const originals = () => ({
        events: driver.db.prepare("SELECT * FROM replica_events ORDER BY id").all(),
        outbox: driver.db.prepare("SELECT * FROM replica_outbox ORDER BY rowid").all(),
        receipts: driver.db.prepare("SELECT * FROM replica_applications ORDER BY event_id").all(),
        baseline: driver.db.prepare("SELECT id,baseline FROM replica_rows ORDER BY id").all(),
        body: driver.db.prepare("SELECT typeof(body),hex(body) FROM notes").get(),
      });
      const before = originals();
      expect(before.outbox.length).toBeGreaterThan(0);
      const options = { initialization: "resume" as const, previousProfiles: [previous] };
      let damage = false;
      const failed = replayFields(() => {
        if (!damage) return;
        if (fault === "OPFS 配额耗尽") throw new DOMException("", "QuotaExceededError");
        if (fault === "原生空间不足") throw new Error("REPLICA_STORAGE_FULL");
        return fault;
      });
      const upgrade = async (fields: ReplayFields) => {
        const upgraded = await open({
          ...options,
          upgradeOnly: "metadata",
          eventWindow: false,
          stageReplayFields(input) {
            // 两笔编辑之间的完整正文只可能来自合并，基线与增量不会触发故障。
            if (fields === failed && "fields" in input) {
              const [text] = yjsTextReplicaCodec.toSql(input.fields.body.value);
              damage = text.kind === "text" && text.value === intermediate;
            } else damage = false;
            fields.stage(input);
          },
        });
        try {
          fields.check();
        } finally {
          upgraded.close({ keepDatabase: true });
        }
      };
      const expected =
        fault === "短写" || fault === "损坏" ? /REPLICA_CHANGESET_DAMAGED/ : /REPLICA_STORAGE_FULL/;
      if (fault === "损坏") await expect(upgrade(failed)).rejects.toThrow();
      else await expect(upgrade(failed)).rejects.toThrow(expected);
      expect(() => failed.check()).toThrow(expected);
      reopen();
      expect(profile()).toBe(previous.hash);
      expect(originals()).toEqual(before);
      await upgrade(replayFields());
      reopen();
      expect(profile()).not.toBe(previous.hash);
      const reopened = await open(options);
      try {
        reopened.assertOriginalReplay();
        expect(driver.db.prepare("SELECT body FROM notes").pluck().get()).toBe(final);
        expect(originals()).toEqual(before);
      } finally {
        reopened.close({ keepDatabase: true });
      }
    } finally {
      if (driver.db.open) driver.close();
    }
  }
);
