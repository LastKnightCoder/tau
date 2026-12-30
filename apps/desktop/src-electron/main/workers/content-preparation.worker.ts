import { parentPort } from "node:worker_threads";
import { CollaborationError } from "@tau/collaboration";
import { prepareBlocks, prepareSnapshot } from "../modules/content-runtime/prepare-blocks";
import {
  initializeDocument,
  inspectDocument,
  prepareReconciliation,
} from "../modules/content-runtime/prepare-node-document";
import type { ContentJob, ContentReply } from "../modules/content-runtime/preparation-worker";

async function prepare(job: ContentJob) {
  switch (job.kind) {
    case "initialize":
      return initializeDocument(job.input);
    case "inspect":
      return inspectDocument(job.input);
    case "reconcile":
      return prepareReconciliation(job.input);
    case "blocks":
      return prepareBlocks(job.input);
    case "snapshot":
      return prepareSnapshot(job.input);
  }
}

parentPort?.on("message", async (job: ContentJob) => {
  try {
    const result = await prepare(job);
    parentPort?.postMessage({ result } satisfies ContentReply);
  } catch (error) {
    const failure: ContentReply =
      error instanceof CollaborationError
        ? { error: error.message, code: error.code, status: error.statusCode }
        : { error: error instanceof Error ? error.message : "正文准备失败" };
    parentPort?.postMessage(failure);
  }
});
