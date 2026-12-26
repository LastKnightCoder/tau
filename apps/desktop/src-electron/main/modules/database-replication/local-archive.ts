import { verifyArchiveClosure } from "./local-archive-closure";
import { sweepArchive, verifyEventFields } from "./local-archive-collection";
import { decodeArchiveRoot } from "@tau/database-replication/archive-baseline";
import type { IncomingMessage } from "node:http";
import type Database from "better-sqlite3";
import {
  readReplicaArchiveState,
  replicaArchiveScope,
  type ReplicaArchiveScope,
  type ReplicaArchiveState,
  type ReplicaArchiveTask,
} from "@tau/database-replication/archive-coordinator";
import { bytesHash, libraryObjectRoot } from "@tau/database-replication/transport";
import {
  assertCounter,
  canonicalJson,
  readReplicaPublicationGroup,
  decodeReplicaPeerRecord,
  readObject,
  readText,
  replicaVectorCovers,
} from "@tau/db-schema/replication";

export interface LocalArchiveOptions {
  readonly scope: ReplicaArchiveScope;
  readonly members: readonly string[];
  readonly allowCollection?: boolean;
  readonly since: number;
  readonly tokens: Readonly<Record<string, string>>;
}
interface Report {
  readonly clock?: string;
  readonly watermark?: string;
  readonly sequence: string;
  readonly applied: Readonly<Record<string, string>>;
  readonly settled: boolean;
}
interface Ledger {
  readonly clock?: string;
  readonly head: ReplicaArchiveState;
  readonly credentials: Readonly<Record<string, string>>;
  readonly retired: readonly string[];
  readonly reports: Readonly<Record<string, Report>>;
}
function requireArchive(condition: unknown): asserts condition {
  if (!condition) throw new Error("REPLICA_ARCHIVE_UNAVAILABLE");
}
const same = (left: unknown, right: unknown) => canonicalJson(left) === canonicalJson(right);
const hash = (value: string) => bytesHash(Buffer.from(value));

// 只在空白隔离中继启用。成员、水位、撤权和归档头与原件写入共用同一 SQLite 写事务。
export function localReplicaArchive(
  db: Database.Database,
  generation: string,
  token: string,
  options?: LocalArchiveOptions
) {
  const key = "archive-v1";
  const read = db.prepare("SELECT value FROM relay_meta WHERE key=?").pluck();
  if (!options) {
    requireArchive(!read.get(key));
    return;
  }
  const scope = replicaArchiveScope(options.scope);
  const canCollect = options.allowCollection !== false;
  const root = libraryObjectRoot(scope.source, scope.epoch);
  const archive = root + "archive-v1/";
  const events = root + "data/epoch-" + scope.protocolEpoch + "/events/";
  const target = hash(canonicalJson([generation, root]));
  const credentials = new Map<string, string>();
  for (const [actor, secret] of Object.entries(options.tokens)) {
    requireArchive(
      !readText(actor).includes("#") &&
        typeof secret === "string" &&
        secret !== token &&
        /^[!-~]{16,1024}$/.test(secret)
    );
    requireArchive(!credentials.has(hash(secret)));
    credentials.set(hash(secret), actor);
  }
  const initial = readReplicaArchiveState(
    {
      ...scope,
      target,
      parent: scope.checkpoint,
      revision: 1,
      members: [...options.members].sort(),
      since: options.since,
      covered: {},
    },
    scope
  );
  // 只索引未封存的尾段。原包重传已在对象层按同名同内容确认。
  db.exec(`CREATE TABLE IF NOT EXISTS archive_tail(
    actor TEXT NOT NULL, sequence INTEGER NOT NULL, clock INTEGER NOT NULL,
    PRIMARY KEY(actor,sequence)) WITHOUT ROWID`);
  db.exec(`CREATE TABLE IF NOT EXISTS archive_holds(
    actor TEXT NOT NULL, object TEXT NOT NULL, PRIMARY KEY(actor,object)) WITHOUT ROWID`);
  const hold = db.prepare("INSERT OR IGNORE INTO archive_holds VALUES(?,?)");
  const release = db.prepare("DELETE FROM archive_holds WHERE object=?");
  const append = db.prepare("INSERT INTO archive_tail VALUES(?,?,?)");
  const observed = db
    .prepare("SELECT clock FROM archive_tail WHERE actor=? AND sequence=?")
    .safeIntegers()
    .pluck();
  function settledClock(ledger: Ledger, last: Report | undefined, applied: Report["applied"]) {
    let clock = BigInt(last?.clock ?? ledger.clock ?? "0");
    for (const [actor, sequence] of Object.entries(applied)) {
      const value = observed.get(actor, BigInt(sequence)) as bigint | undefined;
      if (value !== undefined && value > clock) clock = value;
    }
    return clock.toString();
  }
  const save = db.prepare("INSERT OR REPLACE INTO relay_meta(key,value) VALUES(?,?)");
  const object = db
    .prepare("SELECT bytes FROM objects WHERE name=? AND length(bytes)<=4194304")
    .pluck();
  const load = (): Ledger => JSON.parse(read.get(key) as string);
  db.transaction(() => {
    if (!read.get(key)) {
      requireArchive(!db.prepare("SELECT 1 FROM objects LIMIT 1").get());
      save.run(key, canonicalJson({ head: initial, credentials: {}, retired: [], reports: {} }));
    }
    const ledger = load();
    requireArchive(ledger.head.target === target && same(replicaArchiveScope(ledger.head), scope));
    const bindings = { ...ledger.credentials };
    for (const [digest, actor] of credentials) {
      requireArchive(!bindings[digest] || bindings[digest] === actor);
      bindings[digest] = actor;
    }
    save.run(key, canonicalJson({ ...ledger, credentials: bindings }));
  }).immediate();

  function identity(request: IncomingMessage) {
    const actor = request.headers["x-tau-archive-actor"];
    const secret = request.headers["x-tau-archive-token"];
    requireArchive(typeof actor === "string" && typeof secret === "string");
    const issuer = credentials.get(hash(secret));
    requireArchive(issuer && actor === encodeURIComponent(issuer));
    return issuer;
  }
  function members(ledger: Ledger, members: string[]) {
    const head = { ...ledger.head };
    const abandoned = head.task && head.reclaimed;
    delete head.task;
    return {
      ...ledger,
      head: {
        ...head,
        ...(abandoned ? { reclaimed: false } : {}),
        members: members.sort(),
        revision: head.revision + 1,
      },
    };
  }
  function publish(issuer: string, name: string, bytes: Buffer) {
    const ledger = load();
    const { head, reports } = ledger;
    requireArchive(head.members.includes(issuer));
    if (name.startsWith(root + "peers/")) {
      const record = decodeReplicaPeerRecord(bytes);
      const last = Object.hasOwn(reports, issuer) ? reports[issuer] : undefined;
      requireArchive(
        record.issuer === issuer &&
          record.source === scope.source &&
          record.epoch === scope.epoch &&
          name === root + "peers/" + hash(record.actor) + "/" + bytesHash(bytes) + ".json" &&
          BigInt(record.sequence) > BigInt(last?.sequence ?? "0")
      );
      if (record.kind === "watermark") {
        if (record.settled)
          db.prepare("DELETE FROM archive_holds WHERE actor=? AND object='join'").run(issuer);
        requireArchive(
          same(replicaArchiveScope(record), scope) &&
            (!last || replicaVectorCovers(record.applied, last.applied))
        );
        save.run(
          key,
          canonicalJson({
            ...ledger,
            reports: {
              ...reports,
              [issuer]: {
                sequence: record.sequence,
                watermark: bytesHash(bytes),
                clock: record.settled
                  ? settledClock(ledger, last, record.applied)
                  : (last?.clock ?? "0"),
                applied: record.applied,
                settled: record.settled,
              },
            },
          })
        );
      } else {
        requireArchive(last && issuer !== record.actor && head.members.includes(record.actor));
        db.prepare("DELETE FROM archive_holds WHERE actor=?").run(record.actor);
        const next = members(
          ledger,
          head.members.filter(actor => actor !== record.actor)
        );
        save.run(
          key,
          canonicalJson({
            ...next,
            retired: [...ledger.retired, record.actor],
            reports: { ...reports, [issuer]: { ...last, sequence: record.sequence } },
          })
        );
      }
    } else if (name.startsWith(archive)) {
      requireArchive(
        head.task?.owner === issuer &&
          /^(pages|directories|roots)\/[a-f0-9]{64}\.bin$/.test(name.slice(archive.length)) &&
          name.endsWith("/" + bytesHash(bytes) + ".bin")
      );
    } else if (name.startsWith(root + "data/") && name.includes("/events/")) {
      requireArchive(name === events + bytesHash(bytes) + ".bin");
      const frame = readObject(JSON.parse(bytes.toString("utf8")));
      const event = frame.kind === "publication" ? readObject(frame.event) : frame;
      requireArchive(
        event.actor === issuer && event.source === scope.source && event.epoch === scope.epoch
      );
      assertCounter(event.sequence);
      assertCounter(event.clock);
      const report = Object.hasOwn(reports, issuer) ? reports[issuer] : undefined;
      const boundary = head.task?.candidate ?? head.covered;
      const floor = BigInt(Object.hasOwn(boundary, issuer) ? boundary[issuer] : "0");
      requireArchive(
        event.id === issuer + "#" + event.sequence &&
          BigInt(event.sequence) > floor &&
          BigInt(event.clock) > BigInt(ledger.clock ?? "0") &&
          BigInt(event.clock) > BigInt(report?.clock ?? "0") &&
          (!report?.settled ||
            !Object.hasOwn(report.applied, issuer) ||
            BigInt(event.sequence) > BigInt(report.applied[issuer]))
      );
      if (frame.kind === "publication") {
        const group = readReplicaPublicationGroup(frame.group, Number.MAX_SAFE_INTEGER);
        requireArchive(
          group.events.includes(event.id) &&
            group.events.every(
              id => id.startsWith(issuer + "#") && BigInt(id.slice(issuer.length + 1)) > floor
            )
        );
      }
      verifyEventFields(db, head, bytes);
      release.run(bytesHash(bytes));
      append.run(issuer, BigInt(event.sequence), BigInt(event.clock));
    } else if (
      head.committed &&
      name.startsWith(root + "data/epoch-" + scope.protocolEpoch + "/fields/")
    ) {
      requireArchive(
        db
          .prepare("SELECT 1 FROM archive_holds WHERE actor=? AND object<>'join' LIMIT 1")
          .get(issuer) && name.endsWith("/" + bytesHash(bytes) + ".bin")
      );
    } else if (
      head.committed &&
      name.startsWith(root + "data/") &&
      /\/(checkpoints|rollups)\//.test(name)
    ) {
      requireArchive(false);
    }
  }

  function verifyRoot(task: ReplicaArchiveTask, digest: unknown) {
    requireArchive(typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest));
    const bytes = object.get(archive + "roots/" + digest + ".bin") as Buffer | undefined;
    requireArchive(bytes && bytesHash(bytes) === digest);
    const { clock, header } = decodeArchiveRoot(bytes, task);
    // 移除前已上传但尚未声明水位的编辑也必须出现在负责人的固定副本里。
    const published = db
      .prepare("SELECT actor,MAX(sequence) AS last FROM archive_tail GROUP BY actor")
      .safeIntegers()
      .iterate() as Iterable<{ actor: string; last: bigint }>;
    for (const { actor, last } of published)
      if (!task.members.includes(actor))
        requireArchive(
          Object.hasOwn(header.covered, actor) && last <= BigInt(header.covered[actor])
        );
    // 构建期间回来的低时钟旧备份也必须纳入核对，不能让新旧设备对尾段产生不同解释。
    const rows = db
      .prepare("SELECT actor,MAX(sequence) AS last FROM archive_tail WHERE clock<=? GROUP BY actor")
      .safeIntegers()
      .iterate(BigInt(clock)) as Iterable<{ actor: string; last: bigint }>;
    for (const { actor, last } of rows)
      requireArchive(Object.hasOwn(task.candidate, actor) && last <= BigInt(task.candidate[actor]));
    db.prepare("DELETE FROM archive_tail WHERE clock<=?").run(BigInt(clock));
    return { root: digest, clock };
  }

  const apply = db.transaction((issuer: string, value: unknown) => {
    const request = readObject(value);
    requireArchive(same(request.scope, scope));
    let ledger = load();
    if (request.command === "register" && (ledger.head.committed || request.pin !== undefined)) {
      const pin = readObject(request.pin);
      requireArchive(
        pin.target === ledger.head.target &&
          ledger.head.committed &&
          pin.root === ledger.head.committed.root
      );
    }
    if (request.command === "register" && !ledger.head.members.includes(issuer)) {
      requireArchive(!ledger.retired.includes(issuer));
      ledger = members(ledger, [...ledger.head.members, issuer]);
      save.run(key, canonicalJson(ledger));
    }
    const { head, reports } = ledger;
    if (request.command === "stage") {
      requireArchive(
        head.members.includes(issuer) &&
          request.target === head.target &&
          request.parent === head.parent &&
          request.revision === head.revision &&
          typeof request.frame === "string" &&
          /^[a-f0-9]{64}$/.test(request.frame)
      );
      assertCounter(request.sequence);
      if (!db.prepare("SELECT 1 FROM objects WHERE name=?").get(events + request.frame + ".bin")) {
        const floor = head.task?.candidate ?? head.covered;
        const last = Object.hasOwn(reports, issuer) ? reports[issuer] : undefined;
        requireArchive(
          request.actor === issuer &&
            BigInt(request.sequence) > BigInt(Object.hasOwn(floor, issuer) ? floor[issuer] : "0") &&
            (!last?.settled ||
              !Object.hasOwn(last.applied, issuer) ||
              BigInt(request.sequence) > BigInt(last.applied[issuer]))
        );
        hold.run(issuer, request.frame);
      }
      return {};
    }
    if (request.command === "register") hold.run(issuer, "join");
    const blocked =
      !!db.prepare("SELECT 1 FROM archive_holds WHERE object='join' LIMIT 1").get() ||
      head.members.some(actor => !Object.hasOwn(reports, actor) || !reports[actor].settled);
    const covers = (task: ReplicaArchiveTask) =>
      head.members.every(actor => replicaVectorCovers(reports[actor].applied, task.candidate));
    if (request.command === "read" || request.command === "register")
      return { ...head, ...(blocked ? { blocked: true } : {}) };
    requireArchive(head.members.includes(issuer) && !blocked);
    if (request.command === "claim" && !head.task) {
      const next = readReplicaArchiveState({ ...head, task: request.task }, scope);
      requireArchive(
        next.task &&
          (!next.task.compact || head.reclaimed) &&
          next.task.owner === issuer &&
          covers(next.task)
      );
      save.run(key, canonicalJson({ ...ledger, head: next }));
    } else if (request.command === "commit") {
      const { task, ...base } = head;
      requireArchive(task && task.owner === issuer && same(task, request.task) && covers(task));
      const { root, clock } = verifyRoot(task, request.root);
      requireArchive(BigInt(clock) > BigInt(ledger.clock ?? "0"));
      const next = readReplicaArchiveState(
        {
          ...base,
          reclaimed: false,
          parent: root,
          covered: task.candidate,
          committed: { task, root },
          since: Date.now(),
        },
        scope
      );
      save.run(key, canonicalJson({ ...ledger, head: next, clock }));
    } else requireArchive(request.command === "claim");
    return {};
  });
  async function collect(issuer: string, request: Record<string, unknown>) {
    function current() {
      const ledger = load();
      const { head } = ledger;
      requireArchive(
        same(request.scope, scope) &&
          head.committed &&
          !head.task &&
          head.members.includes(issuer) &&
          head.target === request.target &&
          head.parent === request.root &&
          head.revision === request.revision
      );
      return ledger;
    }
    if (!canCollect) throw new Error("REPLICA_DELETE_FORBIDDEN");
    const before = current();
    if (before.head.reclaimed) return { deleted: 0, bytes: 0 };
    const committed = before.head.committed;
    requireArchive(committed);
    const version = () => db.pragma("data_version", { simple: true });
    const stamp = version();
    const get = db.prepare("SELECT bytes FROM objects WHERE name=?").pluck();
    const live = await verifyArchiveClosure(
      { get: async name => get.get(name) as Buffer | undefined },
      committed.task,
      committed.root
    );
    return db
      .transaction(() => {
        const ledger = current();
        if (ledger.head.reclaimed) return { deleted: 0, bytes: 0 };
        requireArchive(
          version() === stamp && !db.prepare("SELECT 1 FROM archive_holds LIMIT 1").get()
        );
        const result = sweepArchive(db, ledger.head, live, ledger.reports);
        save.run(key, canonicalJson({ ...ledger, head: { ...ledger.head, reclaimed: true } }));
        return result;
      })
      .immediate();
  }
  return {
    run: (request: IncomingMessage, value: unknown) => {
      const issuer = identity(request);
      const command = readObject(value);
      return command.command === "collect"
        ? collect(issuer, command)
        : apply.immediate(issuer, value);
    },
    publish: (request: IncomingMessage, name: string, bytes: Buffer) =>
      publish(identity(request), name, bytes),
    remove: (request: IncomingMessage, names: string[]) => {
      requireArchive(
        load().head.members.includes(identity(request)) &&
          !names.some(
            name =>
              name.startsWith(archive) ||
              name.startsWith(root + "peers/") ||
              name.startsWith(root + "data/")
          )
      );
    },
  };
}
