import log from "electron-log";
import { promises as fs } from "node:fs";
import type { Pdf } from "@/types";
import type { Module } from "../types/module";
import databaseModule, { DatabaseConnectReason } from "./database";
import pdfIndexQueue from "./pdf-index-queue";
import PdfTable from "./tables/pdf";
import { RESOURCE_REFERENCE_PREFIX } from "@tau/db-schema/replication";
import { localResourcePath } from "./collaboration/local-resource-path";

const STARTUP_RECONCILE_DELAY_MS = 5000;

type ReconcileEvent =
  | {
      type: "startup";
    }
  | {
      type: "db_connected";
      dbName: string;
      reason: DatabaseConnectReason;
    }
  | {
      type: "replica_committed";
      dbName: string;
    };

class PdfIndexOrchestrator implements Module {
  name = "pdf-index-orchestrator";
  private reconcileChain: Promise<void> = Promise.resolve();
  private lastReconciledDbName: string | null = null;
  private readonly pendingReplicaDatabases = new Set<string>();

  reconcileReplica(dbName: string): Promise<void> {
    if (!this.pendingReplicaDatabases.has(dbName)) {
      this.pendingReplicaDatabases.add(dbName);
      this.enqueueReconcile({ type: "replica_committed", dbName });
    }
    return this.reconcileChain;
  }

  async init() {
    databaseModule.onDatabaseConnected((dbName, reason) => {
      this.enqueueReconcile({
        type: "db_connected",
        dbName,
        reason,
      });
    });

    setTimeout(() => {
      this.enqueueReconcile({ type: "startup" });
    }, STARTUP_RECONCILE_DELAY_MS);

    log.info("[PdfIndexOrchestrator] Module initialized");
  }

  private enqueueReconcile(event: ReconcileEvent) {
    this.reconcileChain = this.reconcileChain
      .then(() => this.handleEvent(event))
      .catch(error => {
        log.error("[PdfIndexOrchestrator] reconcile event failed:", error);
      });
  }

  private async handleEvent(event: ReconcileEvent) {
    if (event.type === "replica_committed") {
      this.pendingReplicaDatabases.delete(event.dbName);
      await this.reconcileForCurrentDb(event.dbName, "replica_committed");
      return;
    }
    if (event.type === "startup") {
      const dbName = databaseModule.getCurrentDatabaseName();
      if (dbName === this.lastReconciledDbName) {
        log.info(`[PdfIndexOrchestrator] Skip startup, already reconciled: ${dbName}`);
        return;
      }
      await this.reconcileForCurrentDb(dbName, "startup_reconcile");
      return;
    }

    if (event.reason === "connect") {
      await this.waitForStartupDelay("db_connected:connect");
    }

    const reason =
      event.reason === "connect"
        ? "startup_reconcile"
        : event.reason === "sync_upload_reconnect"
          ? "sync_upload_reconnect"
          : event.reason === "sync_download_reconnect"
            ? "sync_download_reconnect"
            : "db_switch";
    await this.reconcileForCurrentDb(event.dbName, reason);
  }

  private async waitForStartupDelay(trigger: string) {
    log.info(
      `[PdfIndexOrchestrator] Delay reconcile: trigger=${trigger}, delayMs=${STARTUP_RECONCILE_DELAY_MS}`
    );
    await new Promise<void>(resolve => {
      setTimeout(resolve, STARTUP_RECONCILE_DELAY_MS);
    });
  }

  private async reconcileForCurrentDb(mainDbName: string, reason: string) {
    const db = databaseModule.getDatabase(mainDbName);
    if (!db) {
      log.info(`[PdfIndexOrchestrator] Skip reconcile, database not connected: ${mainDbName}`);
      return;
    }

    const pdfs = PdfTable.getPdfList(db);
    const context = databaseModule.replicaResourceContext(mainDbName);
    let ready = 0;
    let skipped = 0;
    let failed = 0;

    for (const pdf of pdfs) {
      const reading = new AbortController();
      try {
        const check = () => {
          const current = databaseModule.replicaResourceContext(mainDbName);
          if (
            !db.open ||
            databaseModule.getDatabase(mainDbName) !== db ||
            current.locationId !== context.locationId ||
            current.directory !== context.directory ||
            PdfTable.getPdfById(db, pdf.id)?.filePath !== pdf.filePath
          )
            throw new Error("PDF 索引来源已变化，请重新读取");
        };
        check();
        const resolvedPath = await this.resolvePdfPath(pdf, mainDbName, check, reading.signal);
        if (!resolvedPath) {
          skipped += 1;
          continue;
        }
        check();
        const status = await pdfIndexQueue.ensureIndex({
          pdfId: pdf.id,
          resolvedPath,
          fileName: pdf.fileName,
          mainDbName,
        });
        if (status.state === "ready") {
          ready += 1;
        } else if (status.state === "failed") {
          failed += 1;
        }
      } catch (error) {
        failed += 1;
        log.warn(
          `[PdfIndexOrchestrator] ensure index failed: db=${mainDbName}, pdfId=${pdf.id}, fileName=${pdf.fileName}, error=${error}`
        );
      } finally {
        reading.abort();
      }
    }

    this.lastReconciledDbName = mainDbName;
    log.info(
      `[PdfIndexOrchestrator] Reconcile finished: db=${mainDbName}, reason=${reason}, total=${pdfs.length}, ready=${ready}, skipped=${skipped}, failed=${failed}`
    );
  }

  private async resolvePdfPath(
    pdf: Pdf,
    mainDbName: string,
    check: () => void,
    localUntil: AbortSignal
  ): Promise<string | null> {
    const candidatePath = String(pdf.filePath || "").trim();
    if (!candidatePath) {
      if (!pdf.isLocal && pdf.remoteUrl) {
        // 每轮对账都会逐个命中，汇总见 Reconcile finished 的 skipped；文件名不进 session 日志
        log.debug(
          `[PdfIndexOrchestrator] Skip remote PDF without local cache path: pdfId=${pdf.id}, fileName=${pdf.fileName}`
        );
      }
      return null;
    }

    try {
      const resolvedPath = candidatePath.startsWith(RESOURCE_REFERENCE_PREFIX)
        ? await databaseModule.resolveReplicaResource(mainDbName, candidatePath, check, {
            localUntil,
          })
        : localResourcePath(candidatePath, databaseModule.replicaResourceContext(mainDbName));
      check();
      if (!resolvedPath) return null;
      await fs.access(resolvedPath);
      check();
      return resolvedPath;
    } catch (error) {
      const details = { pdfId: pdf.id, error };
      if (!pdf.isLocal && pdf.remoteUrl) {
        log.info("[PdfIndexOrchestrator] Remote PDF cache unavailable", details);
        return null;
      }
      log.warn("[PdfIndexOrchestrator] Local PDF path unavailable", details);
      return null;
    }
  }
}

export default new PdfIndexOrchestrator();
