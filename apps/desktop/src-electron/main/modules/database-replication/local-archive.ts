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
  decodeReplicaPeerRecord,
  readObject,
  readText,
  replicaVectorCovers,
} from "@tau/db-schema/replication";

export interface LocalArchiveOptions {
  readonly scope: ReplicaArchiveScope;
  readonly members: readonly string[];
  readonly since: number;
  readonly tokens: Readonly<Record<string, string>>;
}
interface Report {
  readonly sequence: string;
  readonly applied: Readonly<Record<string, string>>;
  readonly settled: boolean;
}
interface Ledger {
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
    delete head.task;
    return { ...ledger, head: { ...head, members: members.sort(), revision: head.revision + 1 } };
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
                applied: record.applied,
                settled: record.settled,
              },
            },
          })
        );
      } else {
        requireArchive(last && issuer !== record.actor && head.members.includes(record.actor));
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
    }
  }

  function verifyRoot(task: ReplicaArchiveTask, digest: unknown) {
    requireArchive(typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest));
    const bytes = object.get(archive + "roots/" + digest + ".bin") as Buffer | undefined;
    requireArchive(bytes && bytesHash(bytes) === digest);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const value = readObject(JSON.parse(text));
    assertCounter(value.clock);
    const header = readObject(value.header),
      pages = readObject(value.pages);
    requireArchive(
      text ===
        canonicalJson({
          format: "tau-replica-archive",
          version: 1,
          task,
          header,
          clock: value.clock,
          pages,
        })
    );
    return digest;
  }

  const apply = db.transaction((issuer: string, value: unknown) => {
    const request = readObject(value);
    requireArchive(same(request.scope, scope));
    let ledger = load();
    if (request.command === "register" && !ledger.head.members.includes(issuer)) {
      requireArchive(!ledger.retired.includes(issuer));
      ledger = members(ledger, [...ledger.head.members, issuer]);
      save.run(key, canonicalJson(ledger));
    }
    const { head, reports } = ledger;
    const blocked = head.members.some(
      actor => !Object.hasOwn(reports, actor) || !reports[actor].settled
    );
    const covers = (task: ReplicaArchiveTask) =>
      head.members.every(actor => replicaVectorCovers(reports[actor].applied, task.candidate));
    if (request.command === "read" || request.command === "register")
      return { ...head, ...(blocked ? { blocked: true } : {}) };
    requireArchive(head.members.includes(issuer) && !blocked);
    if (request.command === "claim" && !head.task) {
      const next = readReplicaArchiveState({ ...head, task: request.task }, scope);
      requireArchive(next.task && next.task.owner === issuer && covers(next.task));
      save.run(key, canonicalJson({ ...ledger, head: next }));
    } else if (request.command === "commit") {
      const { task, ...base } = head;
      requireArchive(task && task.owner === issuer && same(task, request.task) && covers(task));
      const root = verifyRoot(task, request.root);
      const next = readReplicaArchiveState(
        {
          ...base,
          parent: root,
          covered: task.candidate,
          committed: { task, root },
          since: Date.now(),
        },
        scope
      );
      save.run(key, canonicalJson({ ...ledger, head: next }));
    } else requireArchive(request.command === "claim");
    return {};
  });
  return {
    run: (request: IncomingMessage, value: unknown) => apply.immediate(identity(request), value),
    publish: (request: IncomingMessage, name: string, bytes: Buffer) =>
      publish(identity(request), name, bytes),
    remove: (request: IncomingMessage, names: string[]) => {
      requireArchive(
        load().head.members.includes(identity(request)) &&
          !names.some(name => name.startsWith(archive) || name.startsWith(root + "peers/"))
      );
    },
  };
}
