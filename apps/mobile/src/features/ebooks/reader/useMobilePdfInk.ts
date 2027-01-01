import { useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { PdfInkSession, usePdfInk } from "@tau/pdf-ink";
import { pdfInkTables, validRevision, type PdfInkSource } from "@tau/pdf-ink/contract";
import {
  assertContentWriteContext,
  captureContentWriteContext,
  type ContentWriteContext,
} from "../../../services/content-write-context";
import { runLibraryRequest, prepareLibraryReplacement } from "../../../services/database-runtime";
import { observeMobileLifecycle } from "../../../services/mobile-lifecycle";
import { subscribeReplicaCommits } from "../../../services/replica-notices";
import { getBook, type BookSource, type UnifiedBookEntry } from "../../../services/ebooks";
import { nativePdf } from "./nativePdf";

async function fingerprint(source: BookSource, known: string | null) {
  if (source instanceof Uint8Array) {
    const digest = await crypto.subtle.digest("SHA-256", Uint8Array.from(source));
    return Array.from(new Uint8Array(digest), v => v.toString(16).padStart(2, "0")).join("");
  }
  // 非托管文件在 pdf_open 中已做整件校验。托管文件按阅读器实际使用的分片核验。
  if (known && !source.payload.filePath.startsWith("tau-resource:")) return known.toLowerCase();
  return nativePdf(source).call<string>({ kind: "fingerprint" });
}

// 移动端只在安装远端提交后发出表级变更。本机保活的其他阅读器也需要及时刷新。
type NotifyReader = (key: string, pageIndex?: number) => void;
const readers = new Set<NotifyReader>();

function createSession(source: PdfInkSource, context: ContentWriteContext) {
  const key = JSON.stringify([context.database, context.generation, source.pdfId]);
  let current: NotifyReader | undefined;
  function command<T>(name: string, params?: object) {
    assertContentWriteContext(context);
    return runLibraryRequest(name, () => invoke<T>(name, { source, context, ...params }));
  }
  return new PdfInkSession(
    source,
    {
      read: pageIndex => command("pdf_ink_page", { pageIndex }),
      pending: () => command("pdf_ink_pending"),
      stage: packet => command("pdf_ink_stage", { packet }),
      commit: async (packet, pageIndex) => {
        const result = await command<"saved" | "conflict">("pdf_ink_commit", { packet });
        if (result === "saved")
          for (const refresh of readers) if (refresh !== current) refresh(key, pageIndex);
        return result;
      },
      subscribe: notify => {
        const refresh: NotifyReader = (target, pageIndex) => {
          if (key === target) notify(pageIndex);
        };
        current = refresh;
        readers.add(refresh);
        const foreground = observeMobileLifecycle(active => {
          if (active) notify();
        });
        const stop = subscribeReplicaCommits(context, tables => {
          if (tables.includes("pdfs")) notify("source");
          else if (pdfInkTables.some(t => tables.includes(t))) notify();
        });
        return () => {
          foreground();
          readers.delete(refresh);
          void stop.then(off => off());
        };
      },
    },
    {
      library: context.database,
      generation: JSON.stringify([context.generation, context.version]),
      draftGeneration: context.generation,
    }
  );
}

interface Origin {
  source: BookSource;
  hash: string;
  sourceId: string | null;
  context: ContentWriteContext;
}
export function useMobilePdfInk(
  book: UnifiedBookEntry,
  source: BookSource,
  pageCount: number,
  active: boolean
) {
  const [origin, setOrigin] = useState<Origin>();
  const [failed, setFailed] = useState<BookSource>();
  const [attempt, retry] = useState(0);
  const { id, createTime, sourceId, filePath, isLocal, remoteUrl, contentHash } = book;
  const opened = pageCount > 0;
  useEffect(() => {
    if (!opened) return;
    let current = true;
    const lookup = async () => {
      const context =
        source instanceof Uint8Array ? await captureContentWriteContext() : source.context;
      assertContentWriteContext(context);
      const entry = sourceId ? null : await getBook("pdf", id, context).catch(() => null);
      const owner = sourceId ?? (entry?.createTime === createTime ? entry.sourceId : null);
      const hash = await fingerprint(source, contentHash);
      assertContentWriteContext(context);
      if (!validRevision(hash) || (contentHash && contentHash.toLowerCase() !== hash))
        throw new Error("PDF_INK_SOURCE_CHANGED");
      if (current) setOrigin({ source, hash, context, sourceId: owner });
    };
    void lookup().catch(() => {
      if (current) setFailed(source);
    });
    return () => {
      current = false;
    };
  }, [source, opened, attempt, contentHash, sourceId, createTime, id]);
  const session = useMemo(() => {
    if (!origin || origin.source !== source || !pageCount || failed === source) return null;
    return createSession(
      {
        pdfId: id,
        createdAt: createTime,
        sourceId: sourceId ?? origin.sourceId,
        filePath,
        isLocal,
        remoteUrl,
        pageCount,
        revision: origin.hash,
      },
      origin.context
    );
  }, [origin, source, pageCount, failed, id, createTime, sourceId, filePath, isLocal, remoteUrl]);
  useEffect(() => {
    if (!session || !origin) return;
    return prepareLibraryReplacement(origin.context.database, async () => {
      const check = () => {
        if (session.getSnapshot().pending) throw new Error("PDF_INK_PENDING");
      };
      if (!(await session.flush())) throw new Error("PDF_INK_PENDING");
      check();
      return check;
    });
  }, [origin, session]);
  const ink = usePdfInk(session, active, failed === source, () => {
    setFailed(undefined);
    setOrigin(undefined);
    retry(n => n + 1);
  });
  return { ink, revision: session?.source.revision };
}
