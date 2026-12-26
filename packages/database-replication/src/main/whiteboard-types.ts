import type { WhiteboardDocumentIdentity } from "@tau/collaboration/whiteboard-session";
export type { WhiteboardDocumentIdentity } from "@tau/collaboration/whiteboard-session";
export interface WhiteboardCheckpoint extends WhiteboardDocumentIdentity {
  revision: number;
  hash: string;
}
export interface JournalDocument extends WhiteboardCheckpoint {
  state: Uint8Array;
  projectedRevision: number;
  projectedHash: string;
}
