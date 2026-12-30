import { createHash } from "node:crypto";
import * as Y from "yjs";
import {
  assertContentInitialProjection,
  createInitialNodeDocument,
  materializeContentInitialState,
  readDocumentIdentity,
  validateNodeDocument,
  type ContentDocumentIntent,
  type ContentInitialState,
  type ContentIntentReplay,
} from "@tau/collaboration";
import { reconcileContentProjection } from "@tau/editor-collab";
import type { StoredContentDocument } from "@tau/database-replication/main/content-document";
import type { StoredContentDocumentState } from "../tables/content-document-state";

export interface InitializeJob {
  source: Parameters<typeof createInitialNodeDocument>[0];
  content: Parameters<typeof createInitialNodeDocument>[1];
  contracts: Parameters<typeof createInitialNodeDocument>[2];
}

export type ReconcileJob = {
  stored: StoredContentDocument;
  sourceId: string;
} & (
  | { initial: ContentInitialState }
  | { checkpoint: StoredContentDocumentState; intents: ContentDocumentIntent[] }
);

const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

function capture(doc: Y.Doc) {
  const state = Y.encodeStateAsUpdate(doc);
  return { state, hash: digest(state) };
}

export async function initializeDocument({ source, content, contracts }: InitializeJob) {
  const doc = await createInitialNodeDocument(source, content, contracts, {
    allowLocalResources: true,
  });
  try {
    return capture(doc);
  } finally {
    doc.destroy();
  }
}

export async function inspectDocument(state: Uint8Array) {
  const doc = new Y.Doc({ gc: false });
  try {
    Y.applyUpdate(doc, state);
    await validateNodeDocument(doc, undefined, undefined, { allowLocalResources: true });
    return readDocumentIdentity(doc);
  } finally {
    doc.destroy();
  }
}

export async function prepareReconciliation(job: ReconcileJob) {
  const { stored, sourceId } = job;
  const checkpoint =
    "initial" in job
      ? await materializeContentInitialState(
          { sourceId, documentId: stored.documentId },
          job.initial
        )
      : job.checkpoint;
  const initial = "initial" in job ? job.initial : undefined;
  const intents = "initial" in job ? job.initial.intents : job.intents;
  if (initial) assertContentInitialProjection(initial, stored);
  const intentHistory: ContentIntentReplay[] = [];
  const candidate = await reconcileContentProjection(
    { ...checkpoint, intentBaseHash: initial?.initial.baseHash },
    stored,
    intents,
    entries => intentHistory.push(...entries)
  );
  const before = new Y.Doc({ gc: false });
  try {
    Y.applyUpdate(before, checkpoint.state);
    for (const entry of intentHistory) Y.applyUpdate(before, entry.state);
    const original = capture(before);
    const next = capture(candidate);
    return {
      next,
      initial: initial ? { state: checkpoint.state, hash: checkpoint.hash } : undefined,
      intentHistory,
      title: intents.length || initial ? candidate.getText("title").toString() : undefined,
      history:
        original.hash === next.hash
          ? undefined
          : {
              original,
              update: Y.encodeStateAsUpdate(candidate, Y.encodeStateVector(before)),
            },
    };
  } finally {
    before.destroy();
    candidate.destroy();
  }
}
