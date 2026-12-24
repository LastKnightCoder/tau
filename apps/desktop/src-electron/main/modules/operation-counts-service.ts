import { pendingReplicaPreparation } from "./database-replication/managed";
import type Database from "better-sqlite3";
import { settleOperationDailyCounts } from "@tau/database-replication/main/operation-counts";
import { warnThrottled } from "../utils/throttled-log";

export class OperationCountsService {
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly databases: () => ReadonlyMap<string, Database.Database>) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.flush(), 1000);
    this.timer.unref();
    this.flush();
  }

  private flush(): void {
    for (const [, db] of this.databases()) {
      if (!db.open || db.inTransaction || pendingReplicaPreparation(db)) continue;
      try {
        settleOperationDailyCounts(db, { prune: true });
      } catch (error) {
        warnThrottled("operation-counts", "[database] 活动日桶结算失败，明细保留", error);
      }
    }
  }
}
