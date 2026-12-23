// @vitest-environment node
import { expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createHash } from "node:crypto";
import {
  createNodeDocument,
  NodeTree,
  bytesToBase64,
  HistoryBaselineRequired,
} from "@tau/collaboration";
import { prepareContentContract } from "@tau/db-schema/content-contracts";
import {
  calculateHistoryResourceCandidate,
  prepareHistoryResources,
  type HistoryResourceCandidate,
} from "../content-history-resources";
import { prepareContentHistoryWithAccess } from "../content-history-preparation";

const digest = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");
async function sample(documentId = "doc") {
  const image = await prepareContentContract("test.image", {
      type: "image",
      dataVersion: 1,
      kind: "block",
      isVoid: true,
      resources: [{ path: "url", kind: "image" }],
    }),
    stable = "a".repeat(64),
    legacy = "~/.editor/resources/旧图😀.png";
  const doc = await createNodeDocument(
    { documentId, baselineId: "baseline", epoch: 0 },
    {
      title: "title",
      bannerBg: "#fff",
      bannerPosition: "center",
      content: [
        {
          type: "image",
          collabId: "stable",
          tauContract: image.id,
          url: `tau-resource:${stable}`,
          ordinary: legacy,
          children: [{ text: "" }],
        },
        {
          type: "image",
          collabId: "old",
          tauContract: image.id,
          url: legacy,
          children: [{ text: "" }],
        },
      ],
    },
    { [image.id]: image.contract },
    { allowLocalResources: true }
  );
  const tree = new NodeTree(doc),
    state = Y.encodeStateAsUpdate(doc);
  tree.removeNode("stable", "user");
  const after = Y.encodeStateAsUpdate(doc),
    delta = Y.encodeStateAsUpdate(doc, Y.encodeStateVectorFromUpdate(state));
  const baseline = {
    id: '["doc","基线😀"]',
    document_id: "doc",
    version_key: "基线😀",
    previous_id: null,
    target_id: null,
    checkpoint: 1,
    metadata: '{"kind":"baseline"}',
    retired: 0,
    state: bytesToBase64(state),
  };
  const edited = {
    ...baseline,
    id: '["doc","edit"]',
    version_key: "edit",
    previous_id: baseline.id,
    checkpoint: 0,
    metadata: '{"kind":"edit","sealed":true}',
    state: bytesToBase64(delta),
  };
  tree.dispose();
  doc.destroy();
  return {
    candidate: {
      phase: "pending",
      ready: false,
      chain: [baseline, edited],
    } satisfies HistoryResourceCandidate,
    stable,
    legacy,
    state,
    after,
  };
}

it("旧本机会话历史仅凭可核验的原始基线接纳，归档原件不改写且拒绝换绑", async () => {
  // 真实schema24历史以稳定正文索引，Yjs原件仍使用旧本机会话身份。
  const f = await sample(`local:${"a".repeat(64)}`);
  const baseline = f.candidate.chain[0];
  const edit = f.candidate.chain[1];
  if (!baseline || !edit) throw new Error("fixture chain missing");
  baseline.version_key = `base:${digest(f.state)}`;
  baseline.id = JSON.stringify([baseline.document_id, baseline.version_key]);
  edit.previous_id = baseline.id;
  const original = JSON.stringify(f.candidate);
  const result = await calculateHistoryResourceCandidate(f.candidate, () => undefined);
  expect(result.value.stateHash).toBe(digest(f.after));
  expect(result.value.resources).toEqual([f.stable]);
  expect(result.value.unresolved).toEqual([digest(f.legacy)]);
  expect(JSON.stringify(f.candidate)).toBe(original);

  const unverified = structuredClone(f.candidate);
  const unverifiedBase = unverified.chain[0];
  if (!unverifiedBase) throw new Error("fixture baseline missing");
  unverifiedBase.version_key = `base:${"0".repeat(64)}`;
  unverifiedBase.id = JSON.stringify([unverifiedBase.document_id, unverifiedBase.version_key]);
  const unverifiedEdit = unverified.chain[1];
  if (!unverifiedEdit) throw new Error("fixture edit missing");
  unverifiedEdit.previous_id = unverifiedBase.id;
  await expect(calculateHistoryResourceCandidate(unverified, () => undefined)).rejects.toThrow(
    "回放无效"
  );
  const foreign = await sample("other-document");
  const foreignBase = foreign.candidate.chain[0];
  if (!foreignBase) throw new Error("fixture baseline missing");
  foreignBase.version_key = `base:${digest(foreign.state)}`;
  foreignBase.id = JSON.stringify([foreignBase.document_id, foreignBase.version_key]);
  const foreignEdit = foreign.candidate.chain[1];
  if (!foreignEdit) throw new Error("fixture edit missing");
  foreignEdit.previous_id = foreignBase.id;
  await expect(
    calculateHistoryResourceCandidate(foreign.candidate, () => undefined)
  ).rejects.toThrow("回放无效");
  const rebound = structuredClone(f.candidate),
    doc = new Y.Doc({ gc: false });
  try {
    Y.applyUpdate(doc, f.after);
    doc.getMap("meta").set("documentId", `local:${"b".repeat(64)}`);
    const reboundEdit = rebound.chain[1];
    if (!reboundEdit) throw new Error("fixture edit missing");
    reboundEdit.state = bytesToBase64(Y.encodeStateAsUpdate(doc));
    await expect(calculateHistoryResourceCandidate(rebound, () => undefined)).rejects.toThrow(
      "回放无效"
    );
  } finally {
    doc.destroy();
  }
});

it("已带稳定身份的旧移动记录不需要额外旁证，即使原始基线已被裁剪", async () => {
  const f = await sample();
  const [base, edit] = f.candidate.chain;
  if (!base || !edit) throw new Error("missing history");
  base.version_key = "mobile-base:baseline";
  base.id = JSON.stringify(["doc", base.version_key]);
  edit.previous_id = base.id;
  const result = await calculateHistoryResourceCandidate(f.candidate, () => undefined);
  expect(result.value.stateHash).toBe(digest(f.after));
});

it.each(["observed-mobile-base", "mobile-base"])(
  "旧移动基线 %s 只有同文档独立原件吻合才允许回放",
  async kind => {
    const f = await sample(`local:${"a".repeat(64)}`);
    const [base, edit] = f.candidate.chain;
    if (!base || !edit) throw new Error("missing history");
    const proof = { ...base, version_key: "base:" + digest(f.state) };
    proof.id = JSON.stringify(["doc", proof.version_key]);
    const bind = (source: string) => {
      base.version_key =
        kind === "mobile-base"
          ? "mobile-base:" + source
          : "observed-mobile-base:" +
            JSON.stringify([JSON.stringify(["library", source]), "baseline", base.metadata]);
      base.id = JSON.stringify(["doc", base.version_key]);
      edit.previous_id = base.id;
    };
    bind(kind === "mobile-base" ? "baseline" : "doc");
    const replay = () => calculateHistoryResourceCandidate(f.candidate, () => undefined);
    await expect(replay()).rejects.toBeInstanceOf(HistoryBaselineRequired);
    const initial = structuredClone(f.candidate);
    f.candidate.chain.unshift(proof);
    let committed = false;
    await prepareHistoryResources({
      read: async extended =>
        committed
          ? { phase: "prepared", ready: true, chain: [] }
          : extended
            ? f.candidate
            : initial,
      commit: async (value, extended) => {
        expect(extended).toBe(true);
        expect(value.value.stateHash).toBe(digest(f.after));
        committed = true;
      },
      check: () => undefined,
    });
    expect(committed).toBe(true);
    bind("other");
    await expect(replay()).rejects.toMatchObject({
      historyMismatch: expect.stringMatching(/^baseline-/),
    });
    proof.state = bytesToBase64(f.after);
    await expect(replay()).rejects.toMatchObject({ historyMismatch: "baseline-digest" });
  }
);

it("桌面归档的旧会话基线须与正文、原件摘要和元数据一致才能回放后续编辑", async () => {
  // 桌面归档保留 local 会话身份，版本键记录主库正文 ID 或本机缓存的复合 ID。
  const f = await sample(`local:${"a".repeat(64)}`);
  const revision = digest(f.state);
  const replay = (source: string, hash = revision, metadata = '{"kind":"baseline"}') => {
    const candidate = structuredClone(f.candidate);
    const [base, edit] = candidate.chain;
    if (!base || !edit) throw new Error("fixture chain missing");
    base.version_key = `observed-base:${JSON.stringify([source, hash, metadata])}`;
    base.id = JSON.stringify([base.document_id, base.version_key]);
    edit.previous_id = base.id;
    return calculateHistoryResourceCandidate(candidate, () => undefined);
  };
  const cache = '["library","doc"]';
  for (const source of ["doc", cache]) {
    const result = await replay(source);
    expect(result.value.stateHash).toBe(digest(f.after));
    expect(result.value.resources).toEqual([f.stable]);
  }
  await expect(replay('["library","other"]')).rejects.toThrow("回放无效");
  await expect(replay('["","doc"]')).rejects.toThrow("回放无效");
  await expect(replay(cache, digest(f.after))).rejects.toThrow("回放无效");
  await expect(replay(cache, revision, '{"kind":"baseline","sequence":7}')).rejects.toThrow(
    "回放无效"
  );
});

it("旧会话的中途快照须追溯到可核验的原始基线，不能换绑另一会话", async () => {
  // 首次启用同步时，周期性完整快照曾被当作原始基线而遭拒。
  const f = await sample(`local:${"a".repeat(64)}`);
  const [base, edit] = f.candidate.chain;
  if (!base || !edit) throw new Error("fixture chain missing");
  base.version_key = `base:${digest(f.state)}`;
  base.id = JSON.stringify([base.document_id, base.version_key]);
  edit.previous_id = base.id;
  edit.checkpoint = 1;
  edit.state = bytesToBase64(f.after);
  const short = { ...f.candidate, chain: [edit] };
  await expect(calculateHistoryResourceCandidate(short, () => undefined)).rejects.toThrow(
    "缺少原始基线"
  );
  let saved = false;
  await prepareHistoryResources({
    read: async includeBaseline =>
      saved ? { phase: "prepared", ready: true, chain: [] } : includeBaseline ? f.candidate : short,
    commit: async value => {
      expect(value.value.stateHash).toBe(digest(f.after));
      expect(value.chain.map(part => part.id)).toEqual([base.id, edit.id]);
      saved = true;
    },
    check: () => undefined,
  });
  expect(saved).toBe(true);
  const foreign = await sample(`local:${"b".repeat(64)}`);
  edit.state = bytesToBase64(foreign.after);
  await expect(calculateHistoryResourceCandidate(f.candidate, () => undefined)).rejects.toThrow(
    "回放无效"
  );
  edit.state = bytesToBase64(f.after);
  base.state = bytesToBase64(f.after);
  await expect(calculateHistoryResourceCandidate(f.candidate, () => undefined)).rejects.toThrow(
    "回放无效"
  );
});

it("浏览器历史回放包含删除节点的资源，旧路径仅记录摘要并保持归档原字节", async () => {
  const f = await sample(),
    before = JSON.stringify(f.candidate),
    result = await calculateHistoryResourceCandidate(f.candidate, () => undefined);
  expect(result.value.resources).toEqual([f.stable]);
  expect(result.value.unresolved).toEqual([digest(f.legacy)]);
  expect(result.value.stateHash).toBe(digest(f.after));
  const target = f.candidate.chain.at(-1);
  if (!target) throw new Error("fixture missing");
  const header = JSON.stringify([
    target.id,
    target.document_id,
    target.version_key,
    target.previous_id,
    target.target_id,
    0,
    target.metadata,
    0,
  ]);
  const original = Buffer.concat([Buffer.from(header), Buffer.from(target.state, "base64")]);
  expect(result.value.payloadHash).toBe(digest(original));
  expect(JSON.stringify(f.candidate)).toBe(before);
  const broken = structuredClone(f.candidate);
  const brokenEdit = broken.chain[1];
  if (!brokenEdit) throw new Error("fixture edit missing");
  brokenEdit.document_id = "other";
  await expect(calculateHistoryResourceCandidate(broken, () => undefined)).rejects.toThrow(
    "身份链"
  );
  const cycle = structuredClone(f.candidate);
  const cycleEdit = cycle.chain[1];
  if (!cycleEdit) throw new Error("fixture edit missing");
  cycleEdit.previous_id = cycleEdit.id;
  await expect(calculateHistoryResourceCandidate(cycle, () => undefined)).rejects.toThrow("循环");
});

it("工作线程区分原件资源校验失败与可重试的摘要故障", async () => {
  const f = await sample();
  const replies: unknown[] = [];
  const port = {
    postMessage: (reply: unknown) => replies.push(reply),
    onmessage: vi.fn<(event: { data: HistoryResourceCandidate }) => Promise<void>>(),
  };
  vi.stubGlobal("self", port);
  const doc = new Y.Doc({ gc: false });
  try {
    await import("../history-replay.worker");
    Y.applyUpdate(doc, f.state);
    doc.getMap("meta").set("bannerBg", "tau-resource:broken");
    const broken = structuredClone(f.candidate);
    broken.chain[0].state = bytesToBase64(Y.encodeStateAsUpdate(doc));
    await port.onmessage({ data: broken });
    vi.spyOn(crypto.subtle, "digest").mockRejectedValueOnce(new Error("digest unavailable"));
    await port.onmessage({ data: f.candidate });
    expect(replies).toEqual([
      { error: "HISTORY_REPLAY_INVALID" },
      { error: "HISTORY_WORKER_FAILED" },
    ]);
  } finally {
    doc.destroy();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("提交丢确认后从持久缺口继续，换代和未封口版本不会继续提交", async () => {
  const f = await sample();
  let saved = false,
    writes = 0;
  const access = {
    read: async () =>
      saved ? { phase: "prepared" as const, ready: true, chain: [] } : f.candidate,
    commit: async () => {
      writes++;
      saved = true;
      throw new Error("ack lost");
    },
    check: () => undefined,
  };
  await expect(prepareHistoryResources(access)).rejects.toThrow("ack lost");
  expect(await prepareHistoryResources(access)).toBe(true);
  expect(writes).toBe(1);
  expect(
    await prepareHistoryResources({
      ...access,
      read: async () => ({ phase: "pending", ready: false, chain: [] }),
    })
  ).toBe(false);
  let active = true;
  await expect(
    prepareHistoryResources({
      ...access,
      read: async () => {
        active = false;
        return f.candidate;
      },
      check: () => {
        if (!active) throw new Error("DATABASE_REPLACED");
      },
    })
  ).rejects.toThrow("DATABASE_REPLACED");
  expect(writes).toBe(1);
});

it("已归档正文仍等待资源依据，重试后才报告历史准备完成", async () => {
  const f = await sample(),
    detail = {
      contentId: 7,
      createTime: 1,
      documentId: "doc",
      librarySourceId: "source",
      revision: "revision",
      stateHash: digest(f.after),
    },
    context = { database: "library", generation: "generation" };
  let available = false,
    saved: Awaited<ReturnType<typeof calculateHistoryResourceCandidate>> | undefined;
  const access = {
    readState: async () => null,
    readCache: async () => null,
    prepare: async () => ({ phase: "prepared" as const, prepared: true }),
    readResources: async (): Promise<HistoryResourceCandidate> =>
      saved
        ? { phase: "prepared", ready: true, chain: [] }
        : available
          ? f.candidate
          : { phase: "pending", ready: false, chain: [] },
    commitResources: async (value: NonNullable<typeof saved>) => {
      saved = value;
    },
    check: () => undefined,
  };
  expect(await prepareContentHistoryWithAccess(detail, context, access)).toEqual({
    phase: "pending",
    prepared: false,
  });
  available = true;
  const unexpected = async (): Promise<never> => {
    throw new Error("清单重试不能重新装载或归档正文");
  };
  expect(
    await prepareContentHistoryWithAccess(
      detail,
      context,
      {
        ...access,
        readState: unexpected,
        readCache: unexpected,
        prepare: unexpected,
      },
      undefined,
      "resources"
    )
  ).toEqual({
    phase: "prepared",
    prepared: true,
  });
  expect(saved?.value.stateHash).toBe(digest(f.after));
  expect(saved?.value.resources).toEqual([f.stable]);
  expect(saved?.value.unresolved).toEqual([digest(f.legacy)]);
});

it("归档等待期间换库后不读取或提交旧库资源依据", async () => {
  let active = true;
  const unavailable = async (): Promise<never> => {
    throw new Error("旧库资源端口不应继续执行");
  };
  await expect(
    prepareContentHistoryWithAccess(
      {
        contentId: 7,
        createTime: 1,
        documentId: "doc",
        librarySourceId: "source",
        revision: "revision",
        stateHash: "committed",
      },
      { database: "library", generation: "generation" },
      {
        readState: async () => null,
        readCache: async () => null,
        prepare: async () => {
          active = false;
          return { phase: "prepared", prepared: true };
        },
        readResources: unavailable,
        commitResources: unavailable,
        check: () => {
          if (!active) throw new Error("DATABASE_REPLACED");
        },
      }
    )
  ).rejects.toThrow("DATABASE_REPLACED");
});

it("旧会话正文沿移动端归档的同步起点回放，并拒绝篡改的原件摘要", async () => {
  const f = await sample(`local:${"a".repeat(64)}`);
  const { DatabaseSync } = await import("node:sqlite");
  const { readFileSync } = await import("node:fs");
  const db = new DatabaseSync(":memory:");
  try {
    const edit = f.candidate.chain[1];
    if (!edit) throw new Error("缺少编辑历史");
    db.exec(`ATTACH ':memory:' AS history_cache;
      CREATE TEMP TABLE history_documents(document_id,cache_id);
      INSERT INTO history_documents VALUES('doc','["library","doc"]');
      CREATE TABLE history_cache.local_content_history(document_id,sequence,operation_id,baseline_id,checkpoint,metadata,state);`);
    const insert = db.prepare(
      "INSERT INTO history_cache.local_content_history VALUES(?,0,'baseline:0','baseline',0,?,?)"
    );
    const cache = JSON.stringify(["library", "doc"]);
    db.exec(readFileSync("../../packages/db-schema/src/history-archive/mobile-input.sql", "utf8"));
    const replay = async (stateHash: string) => {
      db.exec("DELETE FROM history_cache.local_content_history");
      insert.run(
        cache,
        JSON.stringify({ kind: "baseline", source: "replica", stateHash }),
        f.state
      );
      const row = db.prepare("SELECT native_key,metadata FROM history_raw").get();
      if (!row || typeof row.native_key !== "string" || typeof row.metadata !== "string")
        throw new Error("归档缺少起点");
      const [baseline] = f.candidate.chain;
      const id = JSON.stringify(["doc", row.native_key]);
      return calculateHistoryResourceCandidate(
        {
          ...f.candidate,
          chain: [
            { ...baseline, id, metadata: row.metadata, version_key: row.native_key },
            { ...edit, previous_id: id },
          ],
        },
        () => undefined
      );
    };
    expect((await replay(digest(f.state))).value.stateHash).toBe(digest(f.after));
    await expect(replay(digest(f.after))).rejects.toThrow("回放无效");
  } finally {
    db.close();
  }
});

it("旧正文只有资源迁移可逐字节重现时才接续历史，禁止将额外编辑作为迁移发布", async () => {
  const { openWithHistoryRecovery } = await import("../content-history-recovery");
  const f = await sample("local:" + "a".repeat(64));
  const [base, edit] = f.candidate.chain;
  if (!base || !edit) throw new Error("missing history");
  base.version_key = "base:" + digest(f.state);
  base.id = JSON.stringify(["doc", base.version_key]);
  edit.previous_id = base.id;
  const { value: manifest } = await calculateHistoryResourceCandidate(f.candidate, () => undefined);
  const scope = {
    database: "db",
    configuration: {
      generation: "gen",
      sourceId: "library",
      epoch: "epoch",
      actor: "actor",
      profileHash: "profile",
      tables: [],
    },
  };
  const doc = new Y.Doc({ gc: false });
  Y.applyUpdate(doc, f.after);
  const tree = new NodeTree(doc);
  const reference = "tau-resource:" + "b".repeat(64);
  tree.setProperties("old", { url: reference }, "resource-preparation");
  const { WasmReplicaRuntime } = await import("@tau/database-replication/wasm");
  const { createContentPublicationPolicy } =
    await import("@tau/database-replication/main/content-publication");
  const { readReplicationCatalog } = await import("@tau/database-replication/catalog");
  const { requireMainReplicationPolicies } = await import("@tau/db-schema/main-replication");
  const { compileReplicationProfile } = await import("@tau/db-schema/replication");
  const { readFileSync } = await import("node:fs");
  const driver = (await WasmReplicaRuntime.create()).open();
  const db = driver.db;
  db.exec(readFileSync("../../packages/db-schema/schema/main.sql", "utf8"));
  const catalog = readReplicationCatalog(db);
  const profile = await compileReplicationProfile(
    catalog,
    requireMainReplicationPolicies(catalog),
    async bytes => digest(bytes)
  );
  const policy = createContentPublicationPolicy()(db, profile);
  db.exec(`INSERT INTO contents(id,create_time,update_time,content,count,ref_count)VALUES(1,1,1,'[]',0,1);
    INSERT INTO content_documents(content_id,document_id,format_version,contract_ids,revision)VALUES(1,'doc',4,'[]','revision');`);
  for (const id of [f.stable, reference.slice("tau-resource:".length)])
    db.prepare("INSERT INTO resource_blobs VALUES(?,json_object('rootHash',?))").run(id, id);
  const insert = db.prepare(
    "INSERT INTO content_history_versions(id,document_id,sequence,version_key,previous_id,checkpoint,metadata,state) VALUES(?,'doc',?,?,?,?,?,?)"
  );
  const inventory = db.prepare("INSERT INTO content_history_resources VALUES(?,?)");
  insert.run(base.id, 0, base.version_key, null, 1, base.metadata, f.state);
  insert.run(
    edit.id,
    1,
    edit.version_key,
    base.id,
    0,
    edit.metadata,
    Buffer.from(edit.state, "base64")
  );
  inventory.run(
    base.id,
    JSON.stringify(
      (await calculateHistoryResourceCandidate({ ...f.candidate, chain: [base] }, () => undefined))
        .value
    )
  );
  inventory.run(edit.id, JSON.stringify(manifest));
  const run = async (original: string, current = Y.encodeStateAsUpdate(doc)) => {
    db.prepare(
      "INSERT OR REPLACE INTO content_document_states(content_id,projection_revision,state_hash,state)VALUES(1,'revision',?,?)"
    ).run(digest(current), current);
    const target = {
      ...edit,
      checkpoint: 1,
      previous_id: edit.id,
      version_key: "op:resource",
      id: '["doc","op:resource"]',
      state: bytesToBase64(current),
    };
    let installed: string | undefined;
    const transport = async <T>(command: string, { payload }: { payload: unknown }): Promise<T> => {
      if (command === "library_resource") return original as T;
      if (payload && typeof payload === "object" && "proof" in payload) {
        const proof = payload.proof as { value: { stateHash: string } };
        insert.run(target.id, 2, target.version_key, edit.id, 1, target.metadata, current);
        inventory.run(target.id, JSON.stringify(proof.value));
        installed = proof.value.stateHash;
        return true as T;
      }
      return { chain: [base, edit, target], manifest, stamp: "read", versions: 2, heads: 1 } as T;
    };
    return openWithHistoryRecovery(
      async () => {
        db.transaction(() => policy.assertBaselineReady?.())();
        return installed;
      },
      scope,
      transport,
      () => undefined
    );
  };
  try {
    await expect(run("tau-resource:" + "c".repeat(64))).rejects.toThrow(
      "REPLICA_CONTENT_HISTORY_HASH_MISMATCH"
    );
    const migrated = Y.encodeStateAsUpdate(doc);
    doc.getText("title").insert(0, "unarchived");
    await expect(run(reference)).rejects.toThrow("REPLICA_CONTENT_HISTORY_HASH_MISMATCH");
    await expect(run(reference, migrated)).resolves.toBe(digest(migrated));
  } finally {
    driver.close();
    tree.dispose();
    doc.destroy();
  }
});
