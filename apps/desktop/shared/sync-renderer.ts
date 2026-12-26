import type { SyncRendererRequest } from "@tau/plugins/provider-host";
import {
  networkFailure,
  rememberNetworkFailure,
  type NetworkFailure,
} from "@tau/shared/network-failure";
export type { SyncRendererRequest } from "@tau/plugins/provider-host";
export type { SyncRendererEvent } from "@tau/plugins/provider-host";
export type SyncRendererMessage = SyncRendererRequest & { requestId: string };
export interface SyncRendererReply {
  requestId: string;
  result?: unknown;
  error?: string;
  errorName?: string;
  diagnostic?: NetworkFailure;
}

export function syncFailureReply(requestId: string, error: unknown): SyncRendererReply {
  return {
    requestId,
    error: error instanceof Error ? error.message : String(error),
    errorName: error instanceof Error ? error.name : "Error",
    diagnostic: networkFailure(error),
  };
}

export function syncReplyError(reply: SyncRendererReply) {
  const error = new Error(reply.error);
  error.name = reply.errorName ?? "Error";
  rememberNetworkFailure(error, reply.diagnostic);
  return error;
}

/** 冒号不属于合法库名，临时同步桥不能被普通开库流程认领。 */
export const PAIRING_WORKSPACE_PREFIX = "pairing:";
