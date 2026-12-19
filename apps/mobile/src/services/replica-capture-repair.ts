import { invoke } from "@tauri-apps/api/core";
import type { CaptureIssue } from "@tau/database-replication/captured-source";
import { trackLibraryRequest } from "./ipc-requests";

export interface PendingCaptureRepair {
  generation: string;
  digest: string;
  issues: CaptureIssue[];
  count: number;
}
export type CaptureSupply = Pick<PendingCaptureRepair, "generation" | "digest"> & {
  database: string;
  issue: CaptureIssue;
};

export function pendingCaptureRepair(database: string) {
  const command = "replica_capture_repair";
  return trackLibraryRequest(
    invoke<PendingCaptureRepair | null>(command, { payload: { database } }),
    command
  );
}
