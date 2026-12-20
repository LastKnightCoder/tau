import type { QueryClient, InvalidateQueryFilters } from "@tanstack/react-query";
import { useEbooksI18n } from "./i18n";
import { evictBookCache } from "./bookCache";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  batchUpdateBooks,
  createBookRelatedDoc,
  deleteBookAnnotation,
  deleteBookBookmark,
  deleteBooksBatch,
  deleteBookTag,
  getBook,
  linkBookRelated,
  listBookAnnotations,
  listBookBookmarks,
  listBookRelated,
  listBooks,
  renameBookTag,
  updateBookMeta,
  upsertBookAnnotation,
  saveBookAnnotations,
  upsertBookBookmark,
  type BookAnnotationRecord,
  type BookBookmarkRecord,
  type BookAnnotationUpsertPayload,
  type BookBatchUpdatePayload,
  type BookBookmarkUpsertPayload,
  type BookCreateRelatedDocPayload,
  type BookKind,
  type BookListResponse,
  type BookRef,
  type BookUpdateMetaPayload,
} from "../../services/ebooks";
import { activeDatabase, databaseReplacementState } from "../../services/database-runtime";

export const ebooksQueryKeys = {
  all: () => ["ebooks", activeDatabase()] as const,
  list: () => ["ebooks", activeDatabase(), "list"] as const,
  detail: (kind: BookKind, id: number) => ["ebooks", activeDatabase(), "detail", kind, id] as const,
  annotations: (kind: BookKind, id: number) =>
    ["ebooks", activeDatabase(), "annotations", kind, id] as const,
  bookmarks: (kind: BookKind, id: number) =>
    ["ebooks", activeDatabase(), "bookmarks", kind, id] as const,
  related: (kind: BookKind, id: number) =>
    ["ebooks", activeDatabase(), "related", kind, id] as const,
};

export function useBooksQuery() {
  const { t } = useEbooksI18n();
  const present = (book: BookListResponse["items"][number]) =>
    book.kind === "pdf" && book.lastPage
      ? {
          ...book,
          lastChapterTitle: book.pageCount
            ? t("page.of", { page: book.lastPage, total: book.pageCount })
            : t("page", { page: book.lastPage }),
        }
      : book;
  return useQuery({
    select: library => ({
      ...library,
      items: library.items.map(present),
      continueItems: library.continueItems.map(present),
    }),
    queryKey: ebooksQueryKeys.list(),
    queryFn: listBooks,
    staleTime: 10_000,
  });
}

export function useBookDetailQuery(kind: BookKind, id: number) {
  return useQuery({
    queryKey: ebooksQueryKeys.detail(kind, id),
    queryFn: () => getBook(kind, id),
    retry: (attempt, error) => !String(error).includes("EBOOK_NOT_FOUND") && attempt < 2,
    enabled: Number.isFinite(id) && id > 0,
  });
}

function usePageLabels(kind: BookKind) {
  const { t } = useEbooksI18n();
  return <T extends { pageNum: number; chapterTitle: string }>(rows: T[]) =>
    kind === "pdf"
      ? rows.map(row =>
          row.pageNum >= 0 && (!row.chapterTitle || /^第\s*\d+\s*页$/.test(row.chapterTitle))
            ? { ...row, chapterTitle: t("page", { page: row.pageNum + 1 }) }
            : row
        )
      : rows;
}

export function useBookAnnotationsQuery(kind: BookKind, id: number) {
  const select = usePageLabels(kind);
  return useQuery({
    select,
    queryKey: ebooksQueryKeys.annotations(kind, id),
    queryFn: () => listBookAnnotations(kind, id),
    enabled: Number.isFinite(id) && id > 0,
  });
}

export function useBookBookmarksQuery(kind: BookKind, id: number) {
  const select = usePageLabels(kind);
  return useQuery({
    select,
    queryKey: ebooksQueryKeys.bookmarks(kind, id),
    queryFn: () => listBookBookmarks(kind, id),
    enabled: Number.isFinite(id) && id > 0,
  });
}

export function useBookRelatedQuery(kind: BookKind, id: number) {
  return useQuery({
    queryKey: ebooksQueryKeys.related(kind, id),
    queryFn: () => listBookRelated(kind, id),
    enabled: Number.isFinite(id) && id > 0,
  });
}

// 触发 mutation 和执行 mutationFn 之间，用户可能已切换资料库或恢复了同名库。
function useBookMutation<T, V>(options: {
  mutationFn: (input: V) => Promise<T>;
  onSuccess: (result: T, variables: V) => unknown;
}) {
  const client = useQueryClient();
  const database = activeDatabase();
  const version = databaseReplacementState(database).version;
  const check = () => {
    const state = databaseReplacementState(database);
    if (database !== activeDatabase() || state.active || state.version !== version)
      throw new Error("DATABASE_REPLACED");
  };
  return useMutation({
    mutationFn: async (input: V) => {
      check();
      const value = await options.mutationFn(input);
      check();
      return value;
    },
    onSuccess: options.onSuccess,
    onError: () => {
      if (database === activeDatabase() && version === databaseReplacementState(database).version)
        return refreshBookQueries(client, { queryKey: ebooksQueryKeys.all() });
    },
  });
}

export function useEbookMutations() {
  const queryClient = useQueryClient();

  const invalidateList = () => {
    void refreshBookQueries(queryClient, { queryKey: ebooksQueryKeys.list() });
  };

  const mergeRows = <Row extends BookAnnotationRecord | BookBookmarkRecord>(
    queryKey: readonly unknown[],
    updated: Row[],
    removed?: number
  ) => {
    const state = queryClient.getQueryState<Row[]>(queryKey);
    if (
      !state?.data ||
      state.isInvalidated ||
      state.fetchStatus !== "idle" ||
      state.status !== "success"
    )
      return refreshBookQueries(queryClient, { queryKey });
    const byId = new Map(state.data.map(row => [row.id, row]));
    if (removed !== undefined) byId.delete(removed);
    for (const row of updated) {
      const old = byId.get(row.id);
      if (old && (old.createTime !== row.createTime || old.updateTime >= row.updateTime))
        return refreshBookQueries(queryClient, { queryKey });
      byId.set(row.id, row);
    }
    const rows = [...byId.values()];
    if (rows.length && "notes" in rows[0]) {
      rows.sort((a, b) =>
        a.kind === "pdf"
          ? a.pageNum - b.pageNum || a.createTime - b.createTime
          : a.spineIndex - b.spineIndex || a.progress - b.progress || a.createTime - b.createTime
      );
    } else rows.sort((a, b) => b.createTime - a.createTime);
    queryClient.setQueryData(queryKey, rows);
  };
  const invalidateBook = (kind: BookKind, id: number) => {
    invalidateList();
    void refreshBookQueries(queryClient, { queryKey: ebooksQueryKeys.detail(kind, id) });
  };

  return {
    updateMetaMutation: useBookMutation({
      mutationFn: (payload: BookUpdateMetaPayload) => updateBookMeta(payload),
      onSuccess: (book, patch) => {
        const detailKey = ebooksQueryKeys.detail(book.kind, book.id);
        void queryClient.cancelQueries({ queryKey: detailKey });
        queryClient.setQueryData(detailKey, book);
        void refreshBookQueries(queryClient, { queryKey: detailKey });
        if (patch.resplit) {
          void refreshBookQueries(queryClient, {
            queryKey: ebooksQueryKeys.annotations(book.kind, book.id),
          });
          void refreshBookQueries(queryClient, {
            queryKey: ebooksQueryKeys.bookmarks(book.kind, book.id),
          });
        }
        invalidateList();
      },
    }),
    batchUpdateMutation: useBookMutation({
      mutationFn: (payload: BookBatchUpdatePayload) => batchUpdateBooks(payload),
      onSuccess: () => invalidateList(),
    }),
    deleteBatchMutation: useBookMutation({
      mutationFn: (refs: BookRef[]) => deleteBooksBatch(refs),
      onSuccess: (_, refs) => {
        const removed = new Set(refs.map(ref => ref.kind + ":" + ref.id));
        const list = queryClient.getQueryData<BookListResponse>(ebooksQueryKeys.list());
        for (const book of list?.items ?? []) if (removed.has(book.key)) evictBookCache(book);
        for (const { kind, id } of refs) {
          for (const key of [
            ebooksQueryKeys.detail,
            ebooksQueryKeys.annotations,
            ebooksQueryKeys.bookmarks,
            ebooksQueryKeys.related,
          ])
            queryClient.removeQueries({ queryKey: key(kind, id) });
        }
        invalidateList();
      },
    }),
    renameTagMutation: useBookMutation({
      mutationFn: ({ from, to }: { from: string; to: string }) => renameBookTag(from, to),
      onSuccess: () => invalidateList(),
    }),
    deleteTagMutation: useBookMutation({
      mutationFn: (tag: string) => deleteBookTag(tag),
      onSuccess: () => invalidateList(),
    }),
    saveAnnotationsMutation: useBookMutation({
      mutationFn: (items: BookAnnotationUpsertPayload[]) => saveBookAnnotations(items),
      onSuccess: rows => {
        const first = rows[0];
        if (!first) return;
        invalidateBook(first.kind, first.bookId);
        return mergeRows<BookAnnotationRecord>(
          ebooksQueryKeys.annotations(first.kind, first.bookId),
          rows
        );
      },
    }),
    upsertAnnotationMutation: useBookMutation({
      mutationFn: (payload: BookAnnotationUpsertPayload) => upsertBookAnnotation(payload),
      onSuccess: ann => {
        invalidateBook(ann.kind, ann.bookId);
        return mergeRows<BookAnnotationRecord>(ebooksQueryKeys.annotations(ann.kind, ann.bookId), [
          ann,
        ]);
      },
    }),
    deleteAnnotationMutation: useBookMutation({
      mutationFn: deleteBookAnnotation,
      onSuccess: (_, vars) => {
        invalidateBook(vars.kind, vars.bookId);
        return mergeRows<BookAnnotationRecord>(
          ebooksQueryKeys.annotations(vars.kind, vars.bookId),
          [],
          vars.id
        );
      },
    }),
    upsertBookmarkMutation: useBookMutation({
      mutationFn: (payload: BookBookmarkUpsertPayload) => upsertBookBookmark(payload),
      onSuccess: bm => {
        invalidateBook(bm.kind, bm.bookId);
        return mergeRows<BookBookmarkRecord>(ebooksQueryKeys.bookmarks(bm.kind, bm.bookId), [bm]);
      },
    }),
    deleteBookmarkMutation: useBookMutation({
      mutationFn: deleteBookBookmark,
      onSuccess: (_, vars) => {
        invalidateBook(vars.kind, vars.bookId);
        return mergeRows<BookBookmarkRecord>(
          ebooksQueryKeys.bookmarks(vars.kind, vars.bookId),
          [],
          vars.id
        );
      },
    }),
    createRelatedDocMutation: useBookMutation({
      mutationFn: (payload: BookCreateRelatedDocPayload) => createBookRelatedDoc(payload),
      onSuccess: (_, vars) => {
        return refreshBookQueries(queryClient, {
          queryKey: ebooksQueryKeys.related(vars.kind, vars.bookId),
        });
      },
    }),
    linkRelatedMutation: useBookMutation({
      mutationFn: ({
        kind,
        bookId,
        dstKind,
        dstId,
        relation,
      }: {
        kind: BookKind;
        bookId: number;
        dstKind: string;
        dstId: string;
        relation?: string;
      }) => linkBookRelated(kind, bookId, dstKind, dstId, relation),
      onSuccess: (_, vars) => {
        return refreshBookQueries(queryClient, {
          queryKey: ebooksQueryKeys.related(vars.kind, vars.bookId),
        });
      },
    }),
  };
}

/** 提交前开始的首读不能作为本次提交的结果。 */
export async function refreshBookQueries(client: QueryClient, filters: InvalidateQueryFilters) {
  await client.cancelQueries({ queryKey: filters.queryKey, fetchStatus: "fetching" });
  return client.invalidateQueries(filters);
}
