import { activationDiagnostics } from "../database-replication/activation-diagnostics";
import type Database from "better-sqlite3";
import {
  canonicalJson,
  readHistoryResourceSet,
  type HistoryResourceSet,
  sqlValue,
  readResourceMaterial,
  isUnavailableResource,
} from "@tau/db-schema/replication";
import {
  historyResourceChain,
  replayHistoryResourceChain,
  type HistoryResourceVersion,
} from "@tau/collaboration";
import { createHash } from "node:crypto";
import { decodeHistoryPayload } from "../history-payload";
import {
  expectedHistoryResourceValue,
  historyResourcePayloadHash,
} from "../collaboration/history-resource-admission";

interface Version extends HistoryResourceVersion {
  sequence: number;
}

/** 清单绑定封口后的原载荷，不从后来同路径的文件推断历史内容。 */
export class HistoryResourceSets {
  constructor(private readonly db: Database.Database) {}
  unavailableCount(value: HistoryResourceSet): number {
    const read = this.db.prepare("SELECT manifest FROM resource_blobs WHERE id=?").pluck();
    return (
      value.unresolved.length +
      value.resources.filter(id => {
        const raw = read.get(id);
        return (
          typeof raw === "string" &&
          isUnavailableResource(
            readResourceMaterial(JSON.parse(raw), bytes =>
              createHash("sha256").update(bytes).digest("hex")
            )
          )
        );
      }).length
    );
  }
  private read(id: string): Version | undefined {
    const row = this.db
      .prepare(
        "SELECT id,document_id,sequence,version_key,previous_id,target_id,checkpoint,metadata,state,payload_codec,retired FROM content_history_versions WHERE id=?"
      )
      .get(id) as (Version & { payload_codec: string }) | undefined;
    return (
      row && {
        ...row,
        state: row.state === null ? null : decodeHistoryPayload(row.payload_codec, row.state),
      }
    );
  }
  verifyIdentity(id: string, history: string) {
    const head = this.read(id);
    if (!head) throw new Error("原始历史末端不可用");
    const proof = this.verify(id);
    const chain = historyResourceChain(head, key => this.read(key));
    const root = chain[0];
    if (root.version_key.startsWith("observed-base:")) {
      const [source] = JSON.parse(root.version_key.slice("observed-base:".length));
      if (source !== history && source !== head.document_id)
        throw new Error(
          "REPLICA_CONTENT_HISTORY_HASH_MISMATCH: 原始基线不属于此资料库，保留原输入"
        );
    }
    if (
      chain.some(part => {
        const entry = JSON.parse(part.metadata);
        return entry.kind === "edit" && entry.sealed !== true;
      })
    )
      throw new Error("REPLICA_CONTENT_HISTORY_HASH_MISMATCH: 原始历史尚未封口，保留原输入");
    return { head, chain, hash: proof.stateHash, manifest: proof };
  }
  replayVerified(id: string, history: string) {
    const { head, chain, hash } = this.verifyIdentity(id, history);
    if (head.retired) throw new Error("原始历史末端不可用");
    return { doc: replayHistoryResourceChain(head, chain), hash, predecessor: head.id };
  }
  recoveryManifest(version: HistoryResourceVersion, baseline?: HistoryResourceVersion) {
    return this.expected(version, undefined, baseline);
  }
  insertCheckpoint(entry: HistoryResourceVersion, manifest: HistoryResourceSet) {
    if (!this.db.inTransaction || !entry.checkpoint || !entry.state)
      throw new Error("历史检查点须在事务内与清单一起保存");
    for (const resource of manifest.resources)
      if (!this.db.prepare("SELECT 1 FROM resource_blobs WHERE id=?").get(resource))
        throw new Error("历史资源缺少清单，原件保留");
    this.db
      .prepare(`INSERT INTO content_history_versions(id,document_id,sequence,version_key,previous_id,checkpoint,metadata,state)
            SELECT ?,?,coalesce(max(sequence),-1)+1,?,?,1,?,? FROM content_history_versions WHERE document_id=?`)
      .run(
        entry.id,
        entry.document_id,
        entry.version_key,
        entry.previous_id,
        entry.metadata,
        entry.state,
        entry.document_id
      );
    this.db
      .prepare("INSERT INTO content_history_resources(version_id,data) VALUES(?,?)")
      .run(entry.id, canonicalJson(manifest));
  }
  private expected(
    version: HistoryResourceVersion,
    budget?: { versions: number; bytes: number },
    baseline?: HistoryResourceVersion
  ): HistoryResourceSet {
    return expectedHistoryResourceValue(
      version,
      (table, key) => {
        if (table !== "content_history_versions" || key.length !== 1 || key[0]?.kind !== "text")
          throw new Error("历史资源准备读取地址无效");
        const row =
          baseline && key[0].value === baseline.id
            ? {
                ...baseline,
                checkpoint: BigInt(baseline.checkpoint),
                retired: BigInt(baseline.retired),
                payload_codec: "raw",
              }
            : (this.db
                .prepare("SELECT * FROM content_history_versions WHERE id=?")
                .safeIntegers(true)
                .get(key[0].value) as Record<string, null | string | bigint | Buffer> | undefined);
        return (
          row &&
          Object.fromEntries(
            Object.entries(row).map(([column, value]) => [column, sqlValue(value)])
          )
        );
      },
      budget
    );
  }
  prepare(documentId: string, limit = 16, { requireProgress = false } = {}): boolean {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 64)
      throw new Error("历史资源准备批次超过预算");
    if (this.db.inTransaction) throw new Error("历史资源回放不能持有业务写锁");
    const ids = this.db
      .prepare(`SELECT v.id FROM content_history_versions v LEFT JOIN content_history_resources r ON r.version_id=v.id
      WHERE v.document_id=? AND r.version_id IS NULL AND (json_extract(v.metadata,'$.kind')!='edit' OR json_extract(v.metadata,'$.sealed')=1) ORDER BY v.sequence LIMIT ?`)
      .pluck()
      .all(documentId, limit) as string[];
    for (const id of ids) {
      this.prepareVersion(id);
    }
    activationDiagnostics()?.at("history-page", { versions: ids.length });
    const pending = this.db
      .prepare(
        `SELECT 1 FROM content_history_versions v LEFT JOIN content_history_resources r ON r.version_id=v.id WHERE v.document_id=? AND r.version_id IS NULL LIMIT 1`
      )
      .get(documentId);
    if (requireProgress && pending && !ids.length)
      throw new Error("历史版本尚未封口，资源原材料保留");
    return !pending;
  }
  prepareVersion(id: string): HistoryResourceSet {
    if (this.db.inTransaction) throw new Error("历史资源回放不能持有业务写锁");
    const trace = activationDiagnostics();
    trace?.at("history-read");
    const dataVersion = () => this.db.pragma("data_version", { simple: true });
    const before = dataVersion();
    const version = this.read(id);
    if (!version) throw new Error("历史版本在准备期间已变化");
    const detail = trace && {
      sequence: Number(version.sequence),
      checkpoint: !!version.checkpoint,
      retired: !!version.retired,
      hasPrevious: !!version.previous_id,
      bytes: version.state?.byteLength,
      observedBase: version.version_key.startsWith("observed-base:"),
      base: version.version_key.startsWith("base:"),
    };
    trace?.at("history-metadata", detail);
    const metadata = JSON.parse(version.metadata) as { kind?: string; sealed?: boolean };
    if (metadata.kind === "edit" && metadata.sealed !== true)
      throw new Error("历史版本尚未封口，资源原材料保留");
    trace?.at("history-replay", detail);
    const expected = this.expected(version);
    trace?.at("history-commit", {
      ...detail,
      resources: expected.resources.length,
      unresolved: expected.unresolved.length,
    });
    this.db.transaction(() => {
      const latest = this.read(id);
      // 回放在写锁外进行，其他连接也可能只修改前序或旧移动起点的旁证。
      if (
        before !== dataVersion() ||
        !latest ||
        historyResourcePayloadHash(latest) !== expected.payloadHash
      )
        throw new Error("历史资源准备期间原版本已变化，原材料保留");
      for (const resource of expected.resources)
        if (!this.db.prepare("SELECT 1 FROM resource_blobs WHERE id=?").get(resource))
          throw new Error("历史资源缺少清单，原版本保留");
      this.db
        .prepare("INSERT OR IGNORE INTO content_history_resources(version_id,data)VALUES(?,?)")
        .run(id, canonicalJson(expected));
      const saved = this.db
        .prepare("SELECT data FROM content_history_resources WHERE version_id=?")
        .pluck()
        .get(id);
      if (saved !== canonicalJson(expected))
        throw new Error("同一历史版本的资源清单矛盾，原材料保留");
    })();
    return expected;
  }
  verify(id: string, budget?: { versions: number; bytes: number }): HistoryResourceSet {
    const version = this.read(id),
      raw = this.db
        .prepare("SELECT data FROM content_history_resources WHERE version_id=?")
        .pluck()
        .get(id);
    if (!version || typeof raw !== "string") throw new Error("历史资源清单尚未准备，原版本保留");
    const set = readHistoryResourceSet(JSON.parse(raw));
    if (canonicalJson(set) !== canonicalJson(this.expected(version, budget)))
      throw new Error("历史资源清单与原版本不一致，原材料保留");
    return set;
  }
}
