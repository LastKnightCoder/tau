/**
 * 读出 PDF 文件字节给引擎：本地直接读，远程先缓存到本地；原件不可用时可使用同一 PDF 的资料副本。
 * 查询按库连接、PDF 版本与备用路径隔离；离开后不留大体积字节缓存。
 */

import { useMutation, useQuery } from "@tanstack/react-query";
import { getPdfById, recoverPdf } from "@/commands/pdf";
import { pdfText } from "../i18n";
import { readBinaryFile } from "@/commands";
import { useDatabaseCommands } from "@/hooks/useDatabaseCommands";
import { bindDatabaseCommands, databaseQueryKey } from "@/services/command-context";
import { captureLibraryFiles } from "@/services/library-files";
import type { Pdf } from "@/types";
import { resolvePdfPath, useDatabaseReady } from "../queries";

export interface PdfFileSource {
  bytes: Uint8Array | null;
  resolvedPath: string | null;
  fallback?: boolean;
  sourceId?: string | null;
  version?: number;
  reload?(): void;
  error: Error | null;
  recovery?:
    | { kind: "syncPaused"; retry(): void }
    | { kind: "original"; retry(): void; chooseFile(): void; mismatch: boolean };
}

class PdfMismatchError extends Error {}
const FILE_COMMANDS = { captureLibraryFiles, readBinaryFile, recoverPdf, getPdfById };

export function usePdfFile(pdf: Pdf, fallbackPath?: string): PdfFileSource {
  const { database } = useDatabaseReady();
  const { commands, connectionId } = useDatabaseCommands(FILE_COMMANDS, database);
  const recover = async (source: "remote" | "local") => {
    const { id, createTime, updateTime, remoteUrl } = pdf;
    const result = await commands.recoverPdf({ id, createTime, updateTime, remoteUrl, source });
    if (result === "mismatch") throw new PdfMismatchError(pdfText("reader.hashMismatch"));
    return result === "cancelled" ? null : result;
  };
  const query = useQuery({
    queryKey: databaseQueryKey(
      [
        "pdfs",
        "file",
        database,
        pdf.id,
        pdf.updateTime,
        pdf.originalUnavailable,
        fallbackPath ?? null,
      ],
      connectionId
    ),
    queryFn: async ({ signal }) => {
      const { context } = await commands.captureLibraryFiles();
      const files = bindDatabaseCommands({ readBinaryFile }, { ...context, signal });
      // 旧库第一次建立身份不会修改书目，重读原件时一并核对这个可空字段。
      const current =
        !pdf.sourceId && pdf.id > 0 ? await commands.getPdfById(pdf.id).catch(() => null) : null;
      const sourceId =
        pdf.sourceId ?? (current?.createTime === pdf.createTime ? current?.sourceId : null);
      const read = async (source: Pdf, fallback = false) => {
        const resolvedPath = await resolvePdfPath(source, context);
        const raw = await files.readBinaryFile(resolvedPath);
        return { bytes: raw.slice(), resolvedPath, fallback, sourceId };
      };
      if (pdf.originalUnavailable) {
        signal.throwIfAborted();
        const restored = await recover("remote");
        signal.throwIfAborted();
        if (restored) return read(restored);
      }
      try {
        return await read(pdf);
      } catch (error) {
        signal.throwIfAborted();
        if (!fallbackPath || fallbackPath === (pdf.isLocal ? pdf.filePath : pdf.remoteUrl))
          throw error;
        console.warn("[pdfs] 原件位置不可用，尝试资料中的副本", error);
        const remote = /^https?:\/\//i.test(fallbackPath);
        return read(
          {
            ...pdf,
            isLocal: !remote,
            filePath: remote ? "" : fallbackPath,
            remoteUrl: remote ? fallbackPath : "",
          },
          true
        );
      }
    },
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    networkMode: "always",
    structuralSharing: false,
  });
  const local = useMutation({
    networkMode: "always",
    mutationFn: () => recover("local"),
    onSuccess: async restored => {
      if (restored) await query.refetch();
    },
  });
  const error =
    query.isFetching || local.isPending
      ? null
      : ((pdf.originalUnavailable ? local.error : null) ?? query.error);
  return {
    bytes: query.data?.bytes ?? null,
    resolvedPath: query.data?.resolvedPath ?? null,
    fallback: query.data?.fallback,
    sourceId: query.data?.sourceId,
    version: query.dataUpdatedAt,
    reload: () => {
      void query.refetch();
    },
    error,
    recovery:
      pdf.originalUnavailable && error
        ? {
            kind: "original",
            retry: () => {
              local.reset();
              void query.refetch();
            },
            chooseFile: () => local.mutate(),
            mismatch: error instanceof PdfMismatchError,
          }
        : error instanceof Error && error.message.includes("REPLICA_REGISTRATION_PAUSED")
          ? { kind: "syncPaused", retry: () => void query.refetch() }
          : undefined,
  };
}
