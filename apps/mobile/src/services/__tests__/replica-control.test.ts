import { it, expect, vi } from "vitest";
import { encodeUtf8 } from "@tau/database-replication/bytes";
import { resolveReplicationCatalog } from "@tau/database-replication/catalog";
import { ReplicaRegistrations } from "@tau/database-replication/registration";
import { bytesHash } from "@tau/database-replication/transport";
import { compileReplicationProfile, replicaMetadataPolicies } from "@tau/db-schema/replication";
import SCHEMA_REVISION from "@tau/db-schema/schema/main-version.json";
import { setMobileReplicaControl } from "../replica-control";
import {
  restoreMobileReplicaRegistration,
  type NativeRegistrationObservation,
} from "../replica-registration";
import { setActiveDatabase } from "../database-runtime";

it("批注正文异常能定位到笔记和子节点，日志不包含正文", async () => {
  setActiveDatabase("library");
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const metadata = JSON.stringify({
      notes: [
        { id: "one", note: [] },
        {
          id: "two",
          note: [{ type: "paragraph", children: [{ text: "private-sample" }, { children: [] }] }],
        },
      ],
    });
    await expect(
      setMobileReplicaControl({
        context: { database: "library", generation: "generation", version: 0 },
        check: () => {},
        registrations: new ReplicaRegistrations({
          read: async () => undefined,
          compare: async () => false,
        }),
        request: { enabled: true, activationId: "activation", providerId: "local" },
        policies: () => ({ ebook_annotations: {} }),
        transport: async <T>(command: string) => {
          if (command === "replica_registration_observe")
            return { generation: "generation", sourceId: "source", catalog: [] } as T;
          if (command === "replica_file_sources")
            return { source: "source", rows: [{ id: "9007199254740993", metadata }] } as T;
          throw new Error(command);
        },
      })
    ).rejects.toMatchObject({ nodePath: [0, 1] });
    expect(log.mock.calls.map(([, details]) => details)).toContainEqual(
      expect.objectContaining({
        table: "ebook_annotations",
        rowId: "9007199254740993",
        field: "notes",
        noteIndex: 1,
        nodePath: [0, 1],
        reason: "invalid-type",
      })
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-sample");
  } finally {
    log.mockRestore();
    setActiveDatabase("");
  }
});

it("首次启用时旧会话提交失败，诊断保留步骤和错误码并隐去会话标识与原文", async () => {
  setActiveDatabase("library");
  const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const id = "private-chat";
    const timestamp = "2026-12-03T00:00:00Z";
    const bytes = encodeUtf8(
      [
        { type: "session", version: 3, id, timestamp, cwd: "" },
        {
          type: "message",
          id: "private-entry",
          parentId: null,
          timestamp,
          message: { role: "user", content: "private-message" },
        },
      ]
        .map(line => JSON.stringify(line))
        .join("\n")
    );
    const failure = "RESOURCE_ORIGINAL_UNAVAILABLE: 敏感例文";
    await expect(
      setMobileReplicaControl({
        context: { database: "library", generation: "generation", version: 0 },
        check: () => undefined,
        registrations: new ReplicaRegistrations({
          read: async () => undefined,
          compare: async () => false,
        }),
        request: { enabled: true, activationId: "activation", providerId: "local" },
        policies: () => ({ chat_session: {}, chat_session_records: {} }),
        transport: async <T>(command: string, { payload }: { payload: unknown }) => {
          if (command === "replica_registration_observe")
            return { generation: "generation", sourceId: "source", catalog: [] } as T;
          if (command !== "replica_pdf_sessions") throw new Error(command);
          const { request } = payload as { request: { action: string } };
          switch (request.action) {
            case "page":
              return { ids: [id] } as T;
            case "begin":
              return { revision: "revision", size: bytes.length } as T;
            case "records":
              return { records: [] } as T;
            case "read":
              return { data: bytes.toString("base64"), nextOffset: bytes.length, eof: true } as T;
            case "commit":
              return Promise.reject(failure);
            default:
              throw new Error(request.action);
          }
        },
      })
    ).rejects.toBe(failure);
    expect(log.mock.calls).toContainEqual([
      "[sync-activation] failed",
      expect.objectContaining({
        stage: "preparing-sessions",
        table: "chat_session_records",
        step: "commit",
        code: "RESOURCE_ORIGINAL_UNAVAILABLE",
      }),
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(
      /private-chat|private-entry|private-message|敏感例文/
    );
  } finally {
    log.mockRestore();
    setActiveDatabase("");
  }
});

async function mobileProfile() {
  const catalog = ["notes", ...Object.keys(replicaMetadataPolicies)].map(name => ({
    name,
    sql: `CREATE TABLE ${name}(id TEXT PRIMARY KEY NOT NULL)`,
    columns: [{ name: "id", type: "TEXT", pk: 1, notnull: 1, dflt_value: null }],
    indexOrigins: [],
    indexes: [],
    triggers: [],
    foreign: [],
  }));
  const profile = await compileReplicationProfile(
    resolveReplicationCatalog(catalog),
    replicaMetadataPolicies,
    async bytes => bytesHash(bytes)
  );
  return { catalog, profile };
}

it("升级后手动恢复核验原身份和升级路径，失败保持暂停并可重试", async () => {
  const records = new Map<string, string>();
  const registrations = new ReplicaRegistrations({
    read: async key => records.get(key),
    compare: async (key, expected, value) => {
      if (records.get(key) !== expected) return false;
      records.set(key, value);
      return true;
    },
  });
  const scope = { sourceId: "source", generation: "generation" };
  // 旧库升级后安全登记仍绑定初始规则，只有主库记录了后续升级。
  const original = { schemaRevision: SCHEMA_REVISION - 1, profile: "a".repeat(64) };
  const initial = await registrations.request(
    {
      ...scope,
      schemaRevision: original.schemaRevision,
      profileHash: original.profile,
      hasReplicaMaterial: false,
    },
    { initialization: "create", providerId: "local" }
  );
  const paused = await registrations.update(initial, { phase: "active", enabled: false });
  const { actor, epoch, providerId, intentId } = paused;
  const { catalog, profile } = await mobileProfile();
  const observation = {
    ...scope,
    schemaRevision: SCHEMA_REVISION,
    hasReplicaMaterial: true,
    actorRetired: false,
    catalog,
    state: { sourceId: scope.sourceId, actor, epoch, profileHash: profile.hash },
    profilePath: JSON.stringify({
      version: 1,
      ...scope,
      actor,
      epoch,
      steps: [original, { schemaRevision: SCHEMA_REVISION, profile: profile.hash }],
    }),
  } satisfies NativeRegistrationObservation;
  const resume = (
    observed: NativeRegistrationObservation,
    prepared: NativeRegistrationObservation = observation
  ) =>
    setMobileReplicaControl({
      context: { database: "library", generation: scope.generation, version: 0 },
      check: () => undefined,
      registrations,
      request: { enabled: true, providerId, intentId },
      policies: () => ({}),
      transport: async <T>(command: string) => {
        if (command === "replica_registration_observe") return observed as T;
        if (command === "replica_registration_prepare") return prepared as T;
        throw new Error(command);
      },
    });
  setActiveDatabase("library");
  try {
    await expect(
      resume({ ...observation, state: { ...observation.state, actor: "other" } })
    ).rejects.toThrow("REPLICA_REGISTRATION_MIGRATION_REQUIRED");
    await expect(resume(observation, { ...observation, profilePath: undefined })).rejects.toThrow(
      "REPLICA_PROFILE_PATH_INVALID"
    );
    expect(await registrations.read(scope)).toEqual(paused);
    await resume(observation);
    expect(await registrations.read(scope)).toMatchObject({
      enabled: true,
      actor,
      epoch,
      profileHash: original.profile,
      schemaRevision: original.schemaRevision,
    });
  } finally {
    setActiveDatabase("");
  }
});

it.each(["换身份前", "已换身份", "登记丢回执", "已完成"] as const)(
  "旧版重新配对%s重开，只有完整登记才允许恢复原库同步",
  async phase => {
    const { catalog, profile } = await mobileProfile();
    const records = new Map<string, string>();
    let lose = false;
    const registrations = new ReplicaRegistrations({
      read: async key => records.get(key),
      compare: async (key, expected, value) => {
        if (records.get(key) !== expected) return false;
        records.set(key, value);
        if (lose) {
          lose = false;
          throw new Error("lost registration acknowledgement");
        }
        return true;
      },
    });
    const scope = { sourceId: "source", generation: "generation" };
    const requested = await registrations.request(
      {
        ...scope,
        schemaRevision: SCHEMA_REVISION,
        profileHash: profile.hash,
        hasReplicaMaterial: false,
      },
      { initialization: "create", providerId: "local" }
    );
    const active = await registrations.update(requested, { phase: "active" });
    const intent = await registrations.requestActorReplacement(active, "a".repeat(64));
    if (phase === "登记丢回执") {
      lose = true;
      await expect(registrations.completeActorReplacement(intent, intent.actor)).rejects.toThrow(
        "lost registration acknowledgement"
      );
    } else if (phase === "已完成")
      await registrations.completeActorReplacement(intent, intent.actor);
    const actor = phase === "换身份前" ? active.actor : intent.actor;
    const identity = { ...scope, epoch: active.epoch, actor };
    const observation = {
      ...scope,
      schemaRevision: SCHEMA_REVISION,
      hasReplicaMaterial: true,
      actorRetired: phase === "换身份前",
      catalog,
      state: { sourceId: scope.sourceId, epoch: active.epoch, actor, profileHash: profile.hash },
      capture: { ...identity, profileHash: profile.hash, tables: ["notes"] },
      profilePath: JSON.stringify({
        version: 1,
        ...identity,
        steps: [{ schemaRevision: SCHEMA_REVISION, profile: profile.hash }],
      }),
    } satisfies NativeRegistrationObservation;
    setActiveDatabase("library");
    let host: Awaited<ReturnType<typeof restoreMobileReplicaRegistration>>;
    try {
      host = await restoreMobileReplicaRegistration({
        context: { database: "library", generation: scope.generation, version: 0 },
        registrations,
        transport: async <T>(command: string) => {
          if (command === "replica_registration_observe") return observation as T;
          throw new Error(command);
        },
        provider: async () => {
          throw new Error("恢复登记不应连接云端");
        },
        check: () => undefined,
        policies: () => ({}),
      });
      if (!host) throw new Error("未恢复资料库");
      if (phase === "已完成") {
        expect(host.status.error).toBeUndefined();
        expect(await registrations.actorReplacement(scope)).toBeUndefined();
      } else {
        expect(host.status.error).toContain("REPLICA_DEVICE_RETIRED");
        expect(await registrations.actorReplacement(scope)).toEqual(intent);
      }
      expect((await registrations.read(scope))?.actor).toBe(actor);
    } finally {
      await host?.close();
      setActiveDatabase("");
    }
  }
);
