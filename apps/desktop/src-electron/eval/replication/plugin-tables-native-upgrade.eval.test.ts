// @vitest-environment node
import { expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { PluginTableReceipt } from "@tau/plugins";
import { declaredMainReplicationPolicies } from "@tau/db-schema/main-replication";
import schema from "@tau/db-schema/schema/main-replica.sql?raw";
import revision from "@tau/db-schema/schema/main-version.json";
import Database from "better-sqlite3";
import type { ReplicationProfile } from "@tau/db-schema/replication";
import { rememberMainReplicaProfile } from "@tau/database-replication/main/profile-material";
import { nativeResourcePort } from "./native-resource-port";
import {
  mainReplicaCaptureTables,
  mainReplicaStoreOptions,
} from "@tau/database-replication/main/storage";
import { mobileReplicaCodecs } from "../../../../mobile/src/services/replica-codecs";
import { mobileContentReplicaProjection } from "../../../../mobile/src/services/replica-content-projection";
import { managedReplicaDatabase } from "../../main/modules/database-replication/managed";
import { NativeReplicaEndpoint } from "../../main/modules/database-replication/native-endpoint";
import ArticleTable from "../../main/modules/tables/article";
import { restoreTableOperation, runTableRequest } from "../../main/modules/tables/plugin-table-api";
import { must } from "../../main/test-support";
import { binding } from "./fixture";
import { openRustReplicaPeer } from "./rust-peer-fixture";
import { createBody, namespace, ordinary, prepareHistory } from "./table-reference-fixture";
import {
  previousSchemaDb,
  previousPolicies,
  previousCodecs,
  previousDesktop,
  upgradeDesktop,
} from "./plugin-tables-compat-fixture";

vi.mock("electron");
vi.mock("../../main/modules/video-note-index-queue");

const unknown = `SELECT event_id, profile_hash, hex(payload) AS original FROM replica_unknown_state
  WHERE table_name='plugin_table_deletions'`;
const galleries = `SELECT i.title,v.name FROM data_table_views v
  JOIN database_item i ON i.data_table_id=v.table_id WHERE v.type='gallery'`;
const notes = `SELECT json_extract(a.tags,'$[0]') AS tag, c.content
  FROM articles a JOIN content_snapshots c ON a.content_id=c.id`;
const initialNote = { tag: "原标签", content: expect.stringContaining("升级前正文") };
const editedNote = { ...initialNote, tag: "手机新标签" };
const scope = {
  databaseName: ":memory:",
  pluginId: "catalog",
  permissions: ["tables:read", "tables:write", "tables:delete"] as const,
};

type Previous = 60 | 61 | 62;
const executable = process.env.TAU_PAGE_FIXTURE;
const versions: Previous[] = executable ? [62, 61, 60] : [62];

async function upgradeMobile(
  directory: string,
  version: Previous,
  profile: ReplicationProfile,
  target: string
) {
  const { chromium } = await import("@playwright/test");
  const { createBusinessBrowserServer } = await import("./business-browser-fixture");
  const file = join(directory, "main.db");
  const generation = "fixture-phone";
  const identity = {
    sourceId: namespace.source,
    epoch: namespace.epoch,
    actor: "phone",
    profileHash: profile.hash,
    generation,
  };
  const db = new Database(file);
  try {
    // 对等端只保管事件，正式 Worker 还需要配对时登记的旧结构与捕获范围。
    rememberMainReplicaProfile(db, profile);
    const capture = { ...identity, tables: mainReplicaCaptureTables(previousPolicies(version)) };
    db.prepare("INSERT INTO replica_capture_state VALUES('main',?,?)").run(
      JSON.stringify(capture),
      db.pragma("schema_version", { simple: true })
    );
    db.prepare("INSERT OR REPLACE INTO schema_meta VALUES('local_generation',?,1)").run(generation);
  } finally {
    db.close();
  }
  const port = nativeResourcePort(directory, join(directory, "native.log"), {
    executable,
    test: "database::capture::tests::native_capture_ports",
    environment: {
      TAU_NATIVE_CAPTURE_DB: file,
      TAU_NATIVE_UPGRADE_SOURCE: "1",
      TAU_FACT_PAGE_BENCH: "1",
    },
    marker: "TAU_NATIVE_CAPTURE_REPLY:",
  });
  let browser, server;
  try {
    server = await createBusinessBrowserServer(
      directory,
      undefined,
      input => port.request(input),
      "index"
    );
    await server.listen();
    browser = await chromium.launchPersistentContext(join(directory, "browser"), {
      headless: true,
      channel: process.env.TAU_BROWSER_CHANNEL ?? "chrome",
    });
    const page = must(browser.pages()[0]);
    await page.goto(must(server.resolvedUrls?.local[0]) + "validation/replication/index.html");
    await page.waitForFunction(() => typeof window.runReplicationUpgrade === "function");
    const registration = {
      ...identity,
      format: "tau-replica-registration",
      version: 1,
      schemaRevision: version,
      providerId: "fixture.storage",
      initialization: "join",
      phase: "active",
      enabled: true,
      intentId: "tables-mixed",
    } as const;
    const result = await page.evaluate(input => window.runReplicationUpgrade(input), {
      registration,
      localFirst: true,
      policies: declaredMainReplicationPolicies(),
      reconcileAfterUpgrade: true,
      relayToken: "unused-upgrade-only",
      upgradeOnly: true as const,
    });
    expect(result).toMatchObject({ origin: profile.hash, profile: target });
  } finally {
    await browser?.close();
    await server?.close();
    await port.close();
  }
}

const scenarios = versions.map(version => ({ version, restore: "升级后" }));
scenarios.push({ version: 62, restore: "升级前" });

it.each(scenarios)(
  "Rust 端 Schema $version 保留未知视图删除并继续编辑笔记，$restore 恢复只生效一次",
  async ({ version, restore }) => {
    const directory = mkdtempSync(join(tmpdir(), "tau-table-mixed-"));
    let desktop = await previousDesktop(version);
    const oldProfile = desktop.profile;
    let native: Awaited<ReturnType<typeof openRustReplicaPeer>> | undefined;
    let phone: NativeReplicaEndpoint | undefined;
    const closePhone = async () => {
      await phone?.close();
      await native?.close();
      phone = undefined;
      native = undefined;
    };
    const open = async (stage: "pair" | "old" | "upgraded") => {
      await closePhone();
      const upgraded = stage === "upgraded";
      native = await openRustReplicaPeer(directory, upgraded && !executable ? schema : "");
      const policies = upgraded ? declaredMainReplicationPolicies() : previousPolicies(version);
      phone = await NativeReplicaEndpoint.open(
        native.connection,
        { nativeBinding: binding },
        { ...namespace, actor: "phone" },
        policies,
        stage === "pair" ? desktop.checkpoint() : undefined,
        upgraded ? mobileReplicaCodecs : previousCodecs,
        {
          ...mainReplicaStoreOptions(policies, { content: mobileContentReplicaProjection }),
          previousProfiles: upgraded ? [oldProfile] : undefined,
          initialization: stage === "pair" ? "create" : "resume",
        }
      );
      return phone;
    };
    try {
      const seed = previousSchemaDb(version, true);
      try {
        writeFileSync(join(directory, "main.db"), seed.serialize());
      } finally {
        seed.close();
      }
      let endpoint = await open("pair");
      expect(endpoint.profile.hash).toBe(oldProfile.hash);
      const body = await createBody(desktop, "升级前正文");
      prepareHistory(ordinary(managedReplicaDatabase(desktop)), body);
      desktop.write(db => ArticleTable.buildArticleFromContent(ordinary(db), body, "", ["原标签"]));
      for (const frame of desktop.frames()) await endpoint.receive(frame);
      await endpoint.reconcile();
      expect(await endpoint.rows(notes)).toEqual([initialNote]);

      desktop = await upgradeDesktop(desktop);
      const db = ordinary(managedReplicaDatabase(desktop));
      const receipt = runTableRequest(db, {
        ...scope,
        requestId: "import",
        request: {
          action: "create",
          input: {
            title: "馆藏",
            fields: [{ key: "title", title: "书名", type: "text", primary: true }],
            views: [{ key: "covers", type: "gallery", name: "封面" }],
          },
        },
      }) as PluginTableReceipt;
      const view = must(receipt.views?.find(view => view.id === receipt.viewIds.covers));
      runTableRequest(db, {
        ...scope,
        requestId: "remove",
        request: {
          action: "views.apply",
          tableId: receipt.tableId,
          input: {
            expectedSchemaRevision: receipt.schemaRevision,
            changes: [{ op: "delete", viewId: view.id, expectedRevision: view.revision }],
          },
        },
      });
      await endpoint.acceptSchema({
        protocolEpoch: 1,
        schemaRevision: revision,
        profileHash: desktop.profile.hash,
        material: await desktop.schemaMaterial(),
      });
      const frames = desktop.frames().reverse();
      for (const frame of [...frames, ...frames]) await endpoint.receive(frame);
      await endpoint.reconcile();
      expect(
        await endpoint.rows("SELECT name FROM sqlite_schema WHERE name LIKE 'plugin_table_%'")
      ).toEqual([]);
      expect(await endpoint.rows("SELECT title FROM database_item")).toEqual([{ title: "馆藏" }]);
      expect(await endpoint.rows(galleries)).toEqual([]);
      const retained = await endpoint.rows(unknown);
      expect(retained).toEqual([
        {
          event_id: expect.any(String),
          profile_hash: desktop.profile.hash,
          original: expect.stringMatching(/^[A-F0-9]+$/),
        },
      ]);

      endpoint = await open("old");
      expect(await endpoint.rows(unknown)).toEqual(retained);
      await endpoint.write(db =>
        db
          .prepare(
            "UPDATE articles SET tags=json_array(?),update_time=update_time+1 WHERE json_extract(tags,'$[0]')=?"
          )
          .run("手机新标签", "原标签")
      );
      for (const frame of await endpoint.frames()) await desktop.receive(frame);
      desktop.reconcile();
      expect(db.prepare(notes).all()).toEqual([editedNote]);
      expect(await endpoint.rows(unknown)).toEqual(retained);

      const restoreView = async () => {
        restoreTableOperation(
          db,
          Number(db.prepare("SELECT id FROM plugin_table_deletions").pluck().get())
        );
        for (const frame of desktop.frames().reverse()) await endpoint.receive(frame);
        await endpoint.reconcile();
      };
      const restored = [{ title: "馆藏", name: "封面" }];
      if (restore === "升级前") {
        await restoreView();
        expect(await endpoint.rows(galleries)).toEqual(restored);
      }

      // 升级及重开期间不补发桌面帧，解包只能取自旧端已保存的材料。
      if (executable) {
        await closePhone();
        await upgradeMobile(directory, version, oldProfile, desktop.profile.hash);
        // 在测试端重新接管连接前读取原生库，避免后续协调掩盖移动端升级遗漏。
        const stored = new Database(join(directory, "main.db"), {
          readonly: true,
          fileMustExist: true,
        });
        try {
          expect(
            stored
              .prepare("SELECT value FROM schema_meta WHERE key='main_schema_version'")
              .pluck()
              .get()
          ).toBe(String(revision));
          expect(stored.prepare("SELECT profile_hash FROM replica_state").pluck().get()).toBe(
            desktop.profile.hash
          );
          expect(stored.prepare(unknown).all()).toEqual([]);
          expect(stored.prepare(notes).all()).toEqual([editedNote]);
          expect(stored.prepare(galleries).all()).toEqual(restore === "升级前" ? restored : []);
          expect(
            stored
              .prepare(`SELECT d.plugin_id, d.restored_time IS NOT NULL AS restored,
            json_extract(d.payload,'$.before.data_table_views[0].name') AS name,
            i.title FROM plugin_table_deletions d JOIN database_item i
            ON i.data_table_id=json_extract(d.payload,'$.tableId')`)
              .all()
          ).toEqual([
            {
              plugin_id: scope.pluginId,
              restored: Number(restore === "升级前"),
              name: "封面",
              title: "馆藏",
            },
          ]);
        } finally {
          stored.close();
        }
      }
      endpoint = await open("upgraded");
      expect(endpoint.profile.hash).toBe(desktop.profile.hash);
      await endpoint.reconcile();
      expect(await endpoint.rows(unknown)).toEqual([]);
      const pending = "SELECT plugin_id FROM plugin_table_deletions WHERE restored_time IS NULL";
      expect(await endpoint.rows(pending)).toEqual(
        restore === "升级前" ? [] : [{ plugin_id: scope.pluginId }]
      );
      expect(await endpoint.rows(notes)).toEqual([editedNote]);
      expect(
        await endpoint.rows(
          "SELECT plugin_id FROM plugin_table_receipts UNION ALL SELECT plugin_id FROM plugin_table_changes"
        )
      ).toEqual([]);
      if (restore === "升级后") await restoreView();
      endpoint = await open("upgraded");
      expect(await endpoint.rows(galleries)).toEqual(restored);
      expect(
        await endpoint.rows(
          "SELECT plugin_id FROM plugin_table_deletions WHERE restored_time IS NOT NULL"
        )
      ).toEqual([{ plugin_id: scope.pluginId }]);
      expect(await endpoint.rows(pending)).toEqual([]);
      expect(await endpoint.rows("PRAGMA foreign_key_check")).toEqual([]);
      expect(await endpoint.rows(notes)).toEqual([editedNote]);
    } finally {
      await closePhone();
      desktop.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  90000
);
