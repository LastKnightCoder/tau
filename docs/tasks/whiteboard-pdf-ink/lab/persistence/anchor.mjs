import { stateHash } from "../../../../../apps/desktop/src-electron/main/modules/whiteboard-documents/journal";
import { model, close, snapshot } from "./board.mjs";
import { decode } from "./facts.mjs";

const version = db => db.pragma("user_version", { simple: true });
export const pin = (owner, seq, state, resources) =>
  stateHash(Buffer.from(JSON.stringify([owner, seq, stateHash(state), resources])));
const readHead = db => db.prepare("SELECT * FROM head").get();
export const aliases = store =>
  store.driver.db.prepare("SELECT resources FROM boards WHERE id='sheet'").pluck().get();

export async function verify(state) {
  const board = model(state);
  try {
    await board.validate();
    const rows = snapshot(board);
    for (const { x, y, cuts, ...fact } of rows) decode(fact, x, y, cuts);
    return rows;
  } finally {
    close(board);
  }
}

// 旧格式已清掉确认部分的增量，首次升级必须另有已核实的落盘版本。
export function upgrade(tail, state, resources, expected, interrupt = false) {
  const { db } = tail;
  if (version(db) === 1) return anchor(tail);
  if (version(db) !== 0 || stateHash(state) !== expected.state || resources !== expected.resources)
    throw Error("升级缺少可信基线");
  db.transaction(() => {
    const { owner, done } = readHead(db);
    if (done !== expected.seq || owner !== expected.owner) throw Error("升级期间基线变化");
    db.exec(`
     CREATE TABLE rescue(owner TEXT PRIMARY KEY,seq INTEGER NOT NULL,base BLOB NOT NULL,resources TEXT NOT NULL,digest TEXT NOT NULL);
     CREATE TABLE inbound(digest TEXT PRIMARY KEY,patch BLOB NOT NULL);
     CREATE TABLE rollover(prior TEXT PRIMARY KEY,candidate BLOB NOT NULL,digest TEXT NOT NULL);
     CREATE TRIGGER stop_old BEFORE INSERT ON edits WHEN EXISTS(SELECT 1 FROM rollover)
       BEGIN SELECT RAISE(ABORT,'原日志已封存'); END;
     PRAGMA user_version=1;
   `);
    db.prepare("INSERT INTO rescue VALUES(?,?,?,?,?)").run(
      owner,
      done,
      state,
      resources,
      pin(owner, done, state, resources)
    );
    if (interrupt) process.exit(84);
  }).immediate();
  return anchor(tail);
}

export function anchor(tail, backup) {
  tail.guard();
  const { db } = tail;
  if (version(db) !== 1) throw Error("恢复版本未知");
  const point = db.prepare("SELECT * FROM rescue").get();
  const head = readHead(db);
  if (!point || head.owner !== point.owner || point.seq > head.done || head.done > head.last)
    throw Error("恢复点损坏或不匹配");
  if (point.digest !== pin(point.owner, point.seq, point.base, point.resources)) {
    if (!backup || point.digest !== pin(point.owner, point.seq, backup, point.resources))
      throw Error("恢复点损坏或不匹配");
    return { ...point, base: Buffer.from(backup) };
  }
  return point;
}

export function material(tail, includePending, backup) {
  return tail.db.transaction(() => {
    const point = anchor(tail, backup);
    const head = readHead(tail.db);
    const last = includePending ? head.last : head.done;
    const entries = tail.db
      .prepare("SELECT * FROM edits WHERE seq>? AND seq<=? ORDER BY seq")
      .all(point.seq, last);
    if (
      entries.length !== last - point.seq ||
      entries.some(
        (row, i) =>
          row.seq !== point.seq + i + 1 || !row.patch || stateHash(row.patch) !== row.digest
      )
    )
      throw Error("恢复增量缺失或损坏");
    const inbound = tail.db.prepare("SELECT * FROM inbound ORDER BY rowid").all();
    if (inbound.some(row => stateHash(row.patch) !== row.digest)) throw Error("远端更新损坏");
    return { ...point, entries: entries.concat(inbound), last };
  })();
}

export function stageSwitch(tail, prior, candidate) {
  const { db } = tail;
  tail.space();
  return db
    .transaction(() => {
      const { last, done } = readHead(db);
      if (done !== last || prior.seq !== done) throw Error("尚有待投影更新");
      const point = anchor(tail);
      if (point.owner !== prior.owner || prior.resources !== point.resources)
        throw Error("换代来源不匹配");
      db.prepare("INSERT INTO rollover VALUES(?,?,?)").run(
        prior.state,
        candidate,
        stateHash(candidate)
      );
    })
    .immediate();
}
