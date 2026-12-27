export interface WhiteboardDocumentIdentity {
  databaseName: string;
  /** 重配安装后的本机草稿归属，不进入文档和同步身份。 */
  draftGeneration?: string;
  documentId: string;
  sourceId: string;
  baselineId: string;
  epoch: number;
}
/** 资料库连接允许使用带或不带 .db 后缀的名称。 */
export const alternateWhiteboardDatabaseName = (name: string): string =>
  name.endsWith(".db") ? name.slice(0, -3) : name + ".db";

export interface WhiteboardDocumentReceipt {
  revision: number;
  projectedRevision: number;
  checkDraftsOnRelease?: boolean;
  error?: string;
}
export interface WhiteboardDocumentOpen extends WhiteboardDocumentReceipt {
  /** 本机复制库的普通输入可在草稿落盘后合并投影；共享会话仍即时提交。 */
  coalesceUpdates?: boolean;
  identity: WhiteboardDocumentIdentity;
  leaseId: string;
  pageId: string;
  state: Uint8Array;
}
export interface WhiteboardDocumentEvent
  extends WhiteboardDocumentReceipt, WhiteboardDocumentIdentity {
  update?: Uint8Array;
  originViewId?: string;
}
export interface WhiteboardDocumentFlushRequest {
  requestId: string;
  leaseId: string;
  sealed: boolean;
  recoverOffline?: boolean;
}
export interface WhiteboardDocumentResume {
  requestId: string;
  leaseId: string;
}
export interface WhiteboardDocumentTarget {
  databaseName: string;
  contentId: number;
}
