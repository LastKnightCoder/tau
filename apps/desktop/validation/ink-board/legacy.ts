import * as Y from "yjs";
import { join } from "node:path";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { WhiteboardModel } from "@tau/collaboration";
import { WhiteboardDocumentRepository } from "@tau/database-replication/main/whiteboard-repository";
import {
  ensureMainSchema,
  assertCurrentMainSchema,
} from "../../src-electron/main/modules/main-schema";

// 只打开刚关闭的发行版沙箱。升级始终在单独备份上进行。
export async function readReleaseBoard(sandbox: string, documentId: string) {
  const filename = join(sandbox, "current.db");
  const legacy = new Database(join(sandbox, "home/.editor/libraries/default/default.db"), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    await legacy.backup(filename);
  } finally {
    legacy.close();
  }
  function openCopy<T>(read: (copy: Database.Database) => T) {
    const copy = new Database(filename, { fileMustExist: true });
    try {
      return read(copy);
    } finally {
      copy.close();
    }
  }
  function checkpoint(copy: Database.Database) {
    const saved = new WhiteboardDocumentRepository(copy, "default.db").read(documentId);
    if (!saved) throw Error("旧库白板检查点缺失");
    return saved.state;
  }
  const version = (copy: Database.Database) =>
    copy.prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'").pluck().get();
  const before = openCopy(copy => {
    const previous = { version: version(copy), state: checkpoint(copy) };
    const stop = Error("LAB_UPGRADE_INTERRUPTED");
    assert.throws(
      () =>
        ensureMainSchema(copy, {
          beforeCommit() {
            throw stop;
          },
        }),
      error => error === stop
    );
    return previous;
  });
  const upgraded = openCopy(copy => {
    assert.equal(version(copy), before.version);
    assert.deepEqual(checkpoint(copy), before.state, "升级回滚后旧笔迹发生改变");
    ensureMainSchema(copy);
    assertCurrentMainSchema(copy);
    return checkpoint(copy);
  });
  return openCopy(copy => {
    ensureMainSchema(copy);
    assertCurrentMainSchema(copy);
    const saved = checkpoint(copy);
    assert.deepEqual(saved, upgraded, "重复打开后白板检查点改变");
    return saved;
  });
}

export function inspectBoard(state: Uint8Array, update?: Uint8Array) {
  const model = new WhiteboardModel(new Y.Doc({ gc: false }));
  try {
    Y.applyUpdate(model.doc, state);
    if (update) Y.applyUpdate(model.doc, update);
    if (model.doc.store.pendingDs || model.doc.store.pendingStructs)
      throw Error("白板更新缺少前置数据");
    const board = model.read();
    if (
      board.pages.length !== 1 ||
      board.pages[0].id !== "p" ||
      board.pages[0].recovery.length ||
      board.recovery.length
    )
      throw Error("重开后的页面或元素归属异常");
    return board;
  } finally {
    model.dispose();
    model.doc.destroy();
  }
}
