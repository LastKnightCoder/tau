import {
  recordReplicaDiagnostic,
  replicaDiagnosticContext,
  replicaDiagnosticId,
} from "@tau/database-replication/diagnostics";
import { getDatabaseConnection } from "@/services/command-context";
import { logThrottled } from "@/utils/throttled-log";
import {
  WhiteboardDocumentClient as SharedClient,
  type WhiteboardDocumentBackend,
  type WhiteboardDocumentTarget,
  type WhiteboardOutbox,
} from "@tau/collaboration/whiteboard-session";
export type {
  PendingWhiteboardUpdate,
  WhiteboardDocumentBackend,
  WhiteboardOutbox,
  WhiteboardSaveState,
} from "@tau/collaboration/whiteboard-session";

export class WhiteboardDocumentClient extends SharedClient {
  constructor(
    target: WhiteboardDocumentTarget,
    backend: WhiteboardDocumentBackend,
    outbox: WhiteboardOutbox
  ) {
    const connection = getDatabaseConnection(target.databaseName)?.connectionId ?? "";
    super(target, backend, outbox, {
      onDraftError(record, error) {
        // 队列持续写不进（如存储配额已满）时拖拽会连发失败：按文档节流，省略的条数随汇总写出
        logThrottled(
          `whiteboard-outbox:${record.documentId}`,
          "error",
          "[whiteboard-sync] 本机待发队列写入失败，这笔编辑只留在内存",
          {
            documentId: record.documentId,
            batchId: record.batchId,
            bytes: record.update.byteLength,
          },
          error
        );
      },
      onApply(action, event) {
        recordReplicaDiagnostic(replicaDiagnosticContext(connection), "apply", action, {
          tables: ["whiteboard_documents"],
          rowHash: replicaDiagnosticId(event.documentId),
          bytes: event.update?.byteLength,
          reason: action === "late" ? "scope" : undefined,
        });
      },
    });
  }
}
