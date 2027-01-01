import { useEffect, useMemo, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { PdfInkSession, usePdfInk } from "@tau/pdf-ink";
import { pdfInkTables, validRevision, type PdfInkSource } from "@tau/pdf-ink/contract";
import {
  readPdfInkPage,
  pendingPdfInk,
  stagePdfInk,
  commitPdfInk,
  pdfInkDraftGeneration,
  pdfInkActivity,
} from "@/commands/pdf";
import { on } from "@/electron";
import { useDatabaseCommands } from "@/hooks/useDatabaseCommands";
import { usePageOptional } from "@/page/PageProvider";
import type { Pdf, PdfInkDrain } from "@/types";
import type { DatabaseReplicaNotice } from "../../../../shared/database-reads";

const commands = {
  readPdfInkPage,
  pendingPdfInk,
  stagePdfInk,
  commitPdfInk,
  pdfInkDraftGeneration,
  pdfInkActivity,
};
function useInkActivity(
  session: PdfInkSession | null,
  active: boolean,
  db: Pick<typeof commands, "pdfInkActivity">
) {
  const [failed, setFailed] = useState<PdfInkSession>();
  const pending = useSyncExternalStore(
    session?.subscribe ?? (() => () => undefined),
    () => session?.getSnapshot().pending ?? false
  );
  const writing = active || pending;
  useLayoutEffect(() => {
    if (!session || !writing) return;
    const send = db.pdfInkActivity;
    const reader = crypto.randomUUID();
    const holds = new Map<string, () => void>();
    let retiring = false;
    let released = false;
    const close = () => {
      if (!released || holds.size) return;
      off?.();
      void send({ kind: "stop", reader }).catch(() => undefined);
    };
    const off = on("pdf:ink-drain", (_event, message: PdfInkDrain) => {
      if (message.reader !== reader) return;
      const { request, action } = message;
      if (action === "resume" || action === "reload") {
        if (action === "reload" && holds.has(request)) session.reload();
        holds.get(request)?.();
        holds.delete(request);
        close();
        return;
      }
      holds.set(request, session.suspend());
      const result =
        action === "exit"
          ? session.preserve(true)
          : action === "delete"
            ? Promise.resolve(!session.getSnapshot().pending)
            : retiring && session.getSnapshot().issue === "save"
              ? session.retry()
              : session.flush();
      void result
        .catch(() => false)
        .then(saved => {
          if (holds.has(request)) return send({ kind: "reply", reader, request, saved });
        })
        .catch(() => {
          holds.get(request)?.();
          holds.delete(request);
          close();
        });
    });
    void send({ kind: "start", reader, pdfId: session.source.pdfId }).catch(() => {
      if (!retiring) setFailed(session);
    });
    return () => {
      retiring = true;
      void session.retire().then(() => {
        released = true;
        close();
      });
    };
  }, [session, writing, db]);
  return !!session && failed === session;
}

export function useDesktopPdfInk(
  pdf: Pdf,
  database: string,
  revision: string | null,
  pageCount: number,
  active: boolean,
  retry: () => void,
  fallback: boolean
) {
  const { commands: db, connectionId } = useDatabaseCommands(commands, database);
  const guard = usePageOptional()?.registerLeaveGuard;
  const { id, createTime, sourceId, filePath, remoteUrl, isLocal, contentHash } = pdf;
  // 无原件摘要时，不能用学习资料的备用路径替原书确立笔迹归属。
  const mismatch =
    (fallback && !contentHash) ||
    (revision !== null &&
      (!validRevision(revision) || (!!contentHash && contentHash.toLowerCase() !== revision)));
  const session = useMemo(() => {
    if (!connectionId || !pageCount || !revision || mismatch) return null;
    const reader = crypto.randomUUID();
    const source: PdfInkSource = {
      pdfId: id,
      createdAt: createTime,
      sourceId: sourceId ?? null,
      filePath,
      remoteUrl,
      isLocal,
      revision,
      pageCount,
    };
    return new PdfInkSession(
      source,
      {
        read: index => db.readPdfInkPage(source, index),
        pending: () => db.pendingPdfInk(source),
        stage: packet => db.stagePdfInk({ source, packet }),
        commit: packet => db.commitPdfInk({ source, packet, reader }),
        subscribe: notify => {
          const replica = on(
            "database:replica-committed",
            (_event, notice: DatabaseReplicaNotice) => {
              if (notice.connectionId !== connectionId || notice.databaseName !== database) return;
              const pdfChange = notice.updates?.find(item => item.table === "pdfs");
              const sourceChanged =
                notice.tables.includes("pdfs") &&
                (!pdfChange ||
                  (pdfChange.ids.includes(id) &&
                    pdfChange.columns.some(column =>
                      [
                        "file_path",
                        "remote_url",
                        "is_local",
                        "create_time",
                        "content_hash",
                      ].includes(column)
                    )));
              if (notice.reset) notify("reset");
              else if (sourceChanged) notify("source");
              else if (pdfInkTables.some(table => notice.tables.includes(table))) notify();
            }
          );
          const local = on(
            "pdf:ink-changed",
            (
              _event,
              notice: {
                databaseName: string;
                pdfId: number;
                pageIndex: number;
                reader?: string;
              }
            ) => {
              if (
                notice.databaseName === database &&
                notice.pdfId === id &&
                notice.reader !== reader
              )
                notify(notice.pageIndex);
            }
          );
          const book = on(
            "pdf:changed",
            (_event, notice: { databaseName: string; sourceChanged?: boolean }) => {
              if (notice.databaseName === database && notice.sourceChanged) notify("source");
            }
          );
          return () => {
            replica?.();
            local?.();
            book?.();
          };
        },
      },
      { library: database, generation: connectionId, draftGeneration: db.pdfInkDraftGeneration }
    );
  }, [
    db,
    connectionId,
    database,
    id,
    createTime,
    sourceId,
    filePath,
    remoteUrl,
    isLocal,
    pageCount,
    revision,
    mismatch,
  ]);
  useEffect(() => {
    if (!session || !guard) return;
    return guard(() => session.leave());
  }, [session, guard]);
  const failed = useInkActivity(session, active, db);
  return usePdfInk(session, active, mismatch || !connectionId || failed, retry);
}
