import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join, resolve } from "node:path";
import { mkdirSync, writeFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import * as Y from "yjs";
import { createNodeDocument, bytesToBase64, NodeTree } from "@tau/collaboration";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import type { CachedContentSession } from "../tauri";

export function nativeCachePort(directory: string) {
  const binary = process.env.TAU_NATIVE_CACHE_RECOVERY_BIN;
  if (!binary) throw new Error("需要已构建的原生缓存验证入口");
  const child = spawn(
    binary,
    [
      "collaboration::cache_adoption::tests::native_cache_recovery_ports",
      "--exact",
      "--ignored",
      "--nocapture",
      "--test-threads=1",
    ],
    {
      env: {
        ...process.env,
        TAU_CACHE_RECOVERY_DIRECTORY: directory,
        TAU_CACHE_RECOVERY_MAIN: join(directory, "main.db"),
      },
      stdio: ["pipe", "pipe", "pipe"],
    }
  );
  let sequence = 0,
    errorOutput = "";
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  child.stderr.on("data", value => {
    errorOutput += String(value);
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve =>
    child.once("exit", (code, signal) => {
      for (const request of pending.values())
        request.reject(new Error(`native cache stopped (${code ?? signal}): ${errorOutput}`));
      pending.clear();
      resolve({ code, signal });
    })
  );
  child.stdin.on("error", error => {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  });
  child.once("error", error => {
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", line => {
    const marker = "TAU_CACHE_RESULT:",
      offset = line.indexOf(marker);
    if (offset < 0) return;
    const value = JSON.parse(line.slice(offset + marker.length)) as {
      id: number;
      ok: unknown;
      error?: string;
    };
    const request = pending.get(value.id);
    if (!request) return;
    pending.delete(value.id);
    if (value.error) request.reject(new Error(value.error));
    else request.resolve(value.ok);
  });
  return {
    async request<T>(input: Record<string, unknown>): Promise<T> {
      const request = ++sequence;
      return new Promise((resolve, reject) => {
        pending.set(request, { resolve: value => resolve(value as T), reject });
        child.stdin.write(JSON.stringify({ ...input, request }) + "\n");
      });
    },
    async close() {
      if (!child.stdin.destroyed && child.exitCode === null && child.signalCode === null)
        child.stdin.end(JSON.stringify({ action: "stop" }) + "\n");
      await closed;
      lines.close();
    },
    closed,
  };
}

export async function exportCacheDraftParity(
  port: ReturnType<typeof nativeCachePort>,
  root: string,
  metadata: unknown,
  id: string
) {
  const cached = await port.request<{ revision: string; draftRevision: string }>({
    action: "cache",
    id,
  });
  for (const kind of ["native", "desktop"]) {
    const directory = join(root, kind);
    mkdirSync(directory, { recursive: true });
    await port.request({ action: "backup", path: join(directory, "input.db") });
    if (kind === "desktop")
      await port.request({ action: "backup", path: join(directory, "collaboration.db") });
    const path = join(directory, "main.db").replaceAll("'", "''");
    await port.request({ action: "mainSQL", sql: `VACUUM INTO '${path}'` });
  }
  await port.request({
    action: "promote",
    payload: { metadata, expectedRevision: cached.revision, draftRevision: cached.draftRevision },
  });
  await port.request({ action: "backup", path: join(root, "native", "collaboration.db") });
  writeFileSync(join(root, "expected.json"), JSON.stringify({ id }));
}

const sqlText = (value: unknown) => "'" + String(value).replaceAll("'", "''") + "'";
export async function nativeCacheFixture(
  cleanup: (() => void | Promise<void>)[],
  value = "未确认源码",
  shared = false,
  withDraft = true,
  createCurrent = true,
  archive = true
) {
  const directory = mkdtempSync(join(tmpdir(), "tau-native-cache-recovery-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const port = nativeCachePort(directory);
  cleanup.push(() => port.close());
  const mainSql = readFileSync(resolve("../../packages/db-schema/schema/main.sql"), "utf8");
  await port.request({
    action: "mainSQL",
    sql:
      mainSql +
      "\nINSERT INTO schema_meta VALUES('local_generation','generation',1); INSERT INTO library_identity VALUES(1,'library','baseline',NULL,1); INSERT INTO contents(id,create_time,update_time,content) VALUES(7,1,1,'[]'); INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision) VALUES(7,'document',2,'[]','revision');",
  });
  const contract = await prepareContentContract("native-source", {
    type: "source",
    kind: "block",
    isVoid: true,
    dataVersion: 1,
    collaboration: { textFields: ["code"] },
  });
  const doc = await createNodeDocument(
    { documentId: "document", baselineId: "baseline", epoch: 0 },
    {
      title: "标题",
      bannerBg: "",
      bannerPosition: "center",
      content: [
        {
          type: "source",
          collabId: "source",
          tauContract: contract.id,
          code: "原文",
          children: [{ text: "" }],
        },
      ],
    },
    { [contract.id]: contract.contract }
  );
  cleanup.push(() => doc.destroy());
  const metadata: CachedContentSession = {
    id: shared ? "document" : "local:library:document:generation",
    mode: shared ? "shared" : "local",
    ownerId: "local",
    role: "owner",
    status: "active",
    members: [],
    updatedAt: 1,
    serverUrl: shared ? "https://collaboration.example" : "",
    title: "标题",
    connection: "connected",
    pending: false,
    leaving: false,
    baselineId: "baseline",
    epoch: 0,
    source: {
      databaseName: "library",
      generation: "generation",
      contentId: 7,
      contentCreatedAt: 1,
      librarySourceId: "library",
      contentDocumentId: "document",
      projectionRevision: "revision",
    },
  };
  const base = Y.encodeStateAsUpdate(doc),
    peer = new Y.Doc({ gc: false });
  Y.applyUpdate(peer, base);
  cleanup.push(() => peer.destroy());
  const write = (state: Uint8Array) => ({
    documentId: metadata.id,
    metadata,
    resources: [],
    references: [],
    state: bytesToBase64(state),
  });
  await port.request({ action: "snapshot", payload: write(base) });
  const vector = Y.encodeStateVector(peer),
    tree = new NodeTree(peer);
  try {
    tree.textField("source", "code").insert(2, "离线");
  } finally {
    tree.dispose();
  }
  await port.request({ action: "append", payload: write(Y.encodeStateAsUpdate(peer, vector)) });
  if (withDraft)
    await port.request({
      action: "input",
      payload: {
        documentId: metadata.id,
        localSource: shared ? undefined : metadata.source,
        baselineId: "baseline",
        epoch: 0,
        viewId: "view",
        nodeId: "source",
        field: "code",
        value,
        revision: "revision",
        sequence: 1,
        baseValue: "原文离线",
      },
    });
  await port.request({
    action: "sql",
    sql: `INSERT INTO settings VALUES('device-private',${sqlText(JSON.stringify({ secret: "fixture secret" }))});`,
  });
  if (archive) await port.request({ action: "discard", id: metadata.id });
  if (shared) {
    metadata.role = "editor";
    metadata.ownerId = "current-owner";
  }
  if (archive && createCurrent) await port.request({ action: "snapshot", payload: write(base) });
  const read = <T>(sql: string) => {
    const db = new DatabaseSync(join(directory, "collaboration.db"), { readOnly: true });
    try {
      return db.prepare(sql).all() as T[];
    } finally {
      db.close();
    }
  };
  return { port, doc, metadata, base, peer, write, read, directory };
}
