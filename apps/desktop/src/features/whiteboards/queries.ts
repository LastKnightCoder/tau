import { queryClient as appQueryClient } from "@/queryClient";
import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  addSubWhiteboard,
  createWhiteboard,
  deleteSubWhiteboard,
  deleteWhiteboard,
  duplicateSubWhiteboard,
  getAllWhiteboards,
  getWhiteboardById,
  getWhiteboardDirectory,
  getWhiteboardByContentId,
  renameSubWhiteboard,
  reorderSubWhiteboard,
  setActiveSubWhiteboard,
  rememberWhiteboardPage,
  getFileBaseName,
  getProjectById,
  getProjectItemByRef,
  getWhiteboardPageHeader,
  readBinaryFile,
  selectFile,
  updateWhiteboardContent,
  updateWhiteboardMeta,
} from "@/commands";
import useUploadResource from "@/hooks/useUploadResource";
import { captureLibraryFiles } from "@/services/library-files";
import { copyFileToLocal } from "@/utils/resouce";
import { isPersistentResourceUrl } from "@tau/db-schema/content-resources";
import {
  onWhiteboardDocumentProjected,
  readWhiteboardShareStatus,
} from "@/commands/whiteboard-document";
import { whiteboardShareStatusKey } from "@/services/whiteboard-documents/keys";
import useSettingStore from "@/stores/useSettingStore";
import { WHITEBOARD_DOCUMENT_VERSION } from "@tau/whiteboard";
import type { ContentEntityTarget } from "@tau/db-schema/content-identities";
import type { Whiteboard, WhiteboardDirectoryEntry, WhiteboardPageHeader } from "@/types";
import { toast } from "@tau/ui";
import { normalizeTags, toItem, type WhiteboardInfo, type WhiteboardItem } from "./model";
import type { BoardCanvasHandle } from "./components/BoardCanvas";
import { saveWhiteboardInfo } from "./save-info";
import { useDatabaseCommands, useDatabaseConnectionId } from "@/hooks/useDatabaseCommands";
import { useDatabaseQuery } from "@/hooks/useDatabaseQuery";

const pagePreferences = { rememberWhiteboardPage };
const whiteboardReads = {
  getWhiteboardDirectory,
  getAllWhiteboards,
  getWhiteboardById,
  getWhiteboardByContentId,
  getWhiteboardPageHeader,
};

const hasBridge = typeof window !== "undefined" && Boolean(window.electron);
const pendingProjectionRefresh = new Map<string, ReturnType<typeof setTimeout>>();
const pendingBodyRefresh = new Map<
  string,
  { documents: Set<string>; started: number; timer: ReturnType<typeof setTimeout> }
>();
const unsubscribeProjected = onWhiteboardDocumentProjected(
  ({ databaseName, documentId, bodyOnly }) => {
    if (pendingProjectionRefresh.has(databaseName)) return;
    const pending = pendingBodyRefresh.get(databaseName);
    if (pending) {
      clearTimeout(pending.timer);
      pendingBodyRefresh.delete(databaseName);
    }
    if (bodyOnly) {
      const documents = pending?.documents ?? new Set<string>();
      documents.add(documentId);
      const started = pending?.started ?? Date.now();
      const timer = setTimeout(
        () => {
          pendingBodyRefresh.delete(databaseName);
          void appQueryClient.invalidateQueries({
            predicate: ({ queryKey, state }) => {
              if (queryKey[0] !== "whiteboards" || !queryKey.includes(databaseName)) return false;
              if (queryKey[1] === "list") return queryKey[3] !== "directory";
              if (queryKey[1] !== "detail" && queryKey[1] !== "owner") return false;
              const cached = state.data as Whiteboard | null | undefined;
              return !cached?.documentId || documents.has(cached.documentId);
            },
          });
        },
        Math.min(450, Math.max(0, started + 2000 - Date.now()))
      );
      pendingBodyRefresh.set(databaseName, { documents, started, timer });
      return;
    }
    pendingProjectionRefresh.set(
      databaseName,
      setTimeout(() => {
        pendingProjectionRefresh.delete(databaseName);
        void appQueryClient.invalidateQueries({
          predicate: query =>
            ["whiteboards", "whiteboard-content", "whiteboard-share"].includes(
              String(query.queryKey[0])
            ) && query.queryKey.includes(databaseName),
        });
      }, 100)
    );
  }
);
import.meta.hot?.dispose(() => {
  unsubscribeProjected();
  pendingProjectionRefresh.forEach(clearTimeout);
  pendingBodyRefresh.forEach(({ timer }) => clearTimeout(timer));
});

const listKey = (database: string) => ["whiteboards", "list", database] as const;
const directoryKey = (database: string) => [...listKey(database), "directory"] as const;
const tabsKey = (database: string, id: number) => ["whiteboards", "tabs", database, id] as const;
const detailKey = (database: string, id: number) =>
  ["whiteboards", "detail", database, id] as const;
const contentTargetKey = (target: ContentEntityTarget) =>
  typeof target === "number" ? target : `${target.sourceId}:${target.kind}:${target.entityId}`;
const contentKey = (database: string, target: ContentEntityTarget) =>
  ["whiteboard-content", database, contentTargetKey(target)] as const;

/* ───────── 列表 ───────── */

/**
 * 全部白板（含各页摘要数据，列表接口原样返回）。写入口不止本页（项目条目、AI 工具、画布页），
 * 本页写入后局部 patch 缓存；复制接收按实际读取依赖后台刷新，连接与页面保持。
 */
export function useWhiteboards() {
  const database = useSettingStore(state => state.setting.database.active);
  const connectionId = useDatabaseConnectionId(database);
  const query = useDatabaseQuery(
    whiteboardReads,
    { databaseName: database, connectionId },
    {
      queryKey: listKey(database),
      queryFn: async commands =>
        hasBridge ? (await commands.getAllWhiteboards()).map(toItem) : [],
      staleTime: 30_000,
      refetchOnWindowFocus: true,
    }
  );
  return { items: query.data ?? null, loading: query.isPending };
}

export function useWhiteboardDirectory() {
  const database = useSettingStore(state => state.setting.database.active);
  const connectionId = useDatabaseConnectionId(database);
  const query = useDatabaseQuery(
    whiteboardReads,
    { databaseName: database, connectionId },
    {
      queryKey: directoryKey(database),
      queryFn: commands => (hasBridge ? commands.getWhiteboardDirectory() : []),
      staleTime: 30_000,
      refetchOnWindowFocus: true,
    }
  );
  return { items: query.data ?? null, loading: query.isPending };
}

/** 侧栏标签子项槽「是否有内容」：有白板带标签才展开 */
export function useWhiteboardNavHasContent() {
  const { items } = useWhiteboardDirectory();
  return Boolean(items?.some(item => item.tags.length > 0));
}

const invalidateList = (client: QueryClient) =>
  client.invalidateQueries({ queryKey: ["whiteboards", "list"] });

/* ───────── 写入 ───────── */

const infoCommands = { getWhiteboardDirectory, updateWhiteboardMeta };

/** 新白板的第一页：空画布 */
const emptyPage = (name: string) => ({
  name,
  data: {
    children: [],
    viewPort: { zoom: 1, minX: 0, minY: 0, width: 0, height: 0 },
    selection: { selectArea: null, selectedElements: [] },
    presentationSequences: [],
    version: WHITEBOARD_DOCUMENT_VERSION,
  },
});

export function useWhiteboardMutations() {
  const client = useQueryClient();
  const uploadResource = useUploadResource();
  const database = useSettingStore(state => state.setting.database.active);
  const { commands, connectionId } = useDatabaseCommands(infoCommands, database);

  return useMemo(() => {
    const patchItem = (board: Whiteboard) => {
      client.setQueryData<WhiteboardItem[]>(listKey(database), prev =>
        prev?.map(item => (item.id === board.id ? toItem(board) : item))
      );
      client.setQueryData(tabsKey(database, board.id), board);
      client.setQueryData(detailKey(database, board.id), board);
      void client.invalidateQueries({ queryKey: directoryKey(database) });
    };
    const updateMeta = async (id: number, patch: Parameters<typeof updateWhiteboardMeta>[1]) => {
      const board = await commands.updateWhiteboardMeta(id, patch);
      patchItem(board);
      return board;
    };

    return {
      async create(info: WhiteboardInfo): Promise<Whiteboard> {
        const title = info.title.trim();
        const board = await createWhiteboard({
          title,
          description: info.description.trim(),
          tags: normalizeTags(info.tags),
          snapshot: "",
          whiteboardContentList: [emptyPage(title || "未命名")],
        });
        void invalidateList(client);
        return board;
      },

      async saveInfo(
        initial: WhiteboardInfo & { id: number },
        next: WhiteboardInfo,
        canvas?: BoardCanvasHandle
      ) {
        const board = await saveWhiteboardInfo(database, commands, initial, next, canvas);
        if (board) patchItem(board);
      },

      /** 选本地图片作封面；取消选择返回 false */
      async pickCover({ id, createTime, snapshot }: WhiteboardItem): Promise<boolean> {
        const { context } = await captureLibraryFiles();
        if (context.databaseName !== database || context.connectionId !== connectionId)
          throw new Error("资料库已切换，请重新选择封面");
        const paths = await selectFile({
          properties: ["openFile"],
          filters: [{ name: "Image", extensions: ["jpg", "jpeg", "png", "gif", "bmp", "webp"] }],
        });
        const path = Array.isArray(paths) ? paths[0] : paths;
        if (!path) return false;
        const data = (await readBinaryFile(path)) as Uint8Array<ArrayBuffer>;
        const file = new File([data], await getFileBaseName(path));
        const uploaded = await uploadResource(file, undefined, context);
        if (!uploaded) throw new Error("封面上传失败");
        // 图床的临时授权地址不能同步，直接保存用户选择的原件。
        const url =
          uploaded.startsWith("tau-resource:") || isPersistentResourceUrl(uploaded)
            ? uploaded
            : await copyFileToLocal(file, context);
        await updateMeta(id, { snapshot: url, expectedCover: { createTime, snapshot } });
        return true;
      },

      removeCover({ id, createTime, snapshot }: WhiteboardItem) {
        return updateMeta(id, { snapshot: "", expectedCover: { createTime, snapshot } });
      },

      async remove(item: WhiteboardItem) {
        await deleteWhiteboard(item.id);
        void client.invalidateQueries({ queryKey: directoryKey(database) });
        client.setQueryData<WhiteboardItem[]>(listKey(database), prev =>
          prev?.filter(x => x.id !== item.id)
        );
      },

      /** 从所有白板上摘掉这个标签（侧栏子项右键「清理」） */
      async clearTag(name: string, items: Pick<WhiteboardItem, "id" | "tags">[]) {
        for (const item of items) {
          if (!item.tags.includes(name)) continue;
          await updateMeta(item.id, { tags: item.tags.filter(t => t !== name) });
        }
      },
    };
  }, [client, uploadResource, database, commands, connectionId]);
}

/* ───────── 详情（多页） ───────── */

/** 一块白板及其页顺序（详情页的页签栏用；页内容各自经 useWhiteboardContent 读取）；传 null 不查询 */
export function useWhiteboardTabs(id: number | null) {
  const database = useSettingStore(state => state.setting.database.active);
  const connectionId = useDatabaseConnectionId(database);
  const query = useDatabaseQuery(
    whiteboardReads,
    { databaseName: database, connectionId },
    {
      queryKey: tabsKey(database, id ?? -1),
      queryFn: async commands => (await commands.getWhiteboardDirectory(id ?? -1))[0] ?? null,
      enabled: hasBridge && id !== null,
    }
  );
  return { board: query.data ?? null, loading: query.isPending, error: query.isError };
}

/** 白板卡片需要封面、元素数和示意图。 */
export function useWhiteboardDetail(id: number | null) {
  const database = useSettingStore(state => state.setting.database.active);
  const connectionId = useDatabaseConnectionId(database);
  const query = useDatabaseQuery(
    whiteboardReads,
    { databaseName: database, connectionId },
    {
      queryKey: detailKey(database, id ?? -1),
      queryFn: commands => commands.getWhiteboardById(id ?? -1, "preview"),
      enabled: hasBridge && id !== null,
    }
  );
  return { board: query.data ?? null, loading: query.isPending, error: query.isError };
}

/** 新页的空画布（与新建白板第一页同形） */
const EMPTY_PAGE_DATA = emptyPage("").data;

/** 页操作：写入后用主进程返回的白板更新详情缓存，并失效列表（页数 / 元素数随之变化） */
export function useWhiteboardPageMutations(boardId: number) {
  const client = useQueryClient();
  const database = useSettingStore(state => state.setting.database.active);

  const { commands } = useDatabaseCommands(pagePreferences, database);

  return useMemo(() => {
    const setBoard = (board: Whiteboard) => {
      client.setQueryData(tabsKey(database, boardId), board);
      client.setQueryData(detailKey(database, boardId), board);
      void invalidateList(client);
    };
    const refetch = async () => setBoard(await getWhiteboardById(boardId));

    return {
      /** 记住停留的页（查看状态，不刷新更新时间） */
      async setActive(pageId: number) {
        client.setQueryData<WhiteboardDirectoryEntry>(tabsKey(database, boardId), prev =>
          prev ? { ...prev, activeWhiteboardContentId: pageId } : prev
        );
        client.setQueryData<WhiteboardItem[]>(listKey(database), prev =>
          prev?.map(item => (item.id === boardId ? { ...item, activePageId: pageId } : item))
        );
        client.setQueryData<Whiteboard>(detailKey(database, boardId), prev =>
          prev ? { ...prev, activeWhiteboardContentId: pageId } : prev
        );
        client.setQueryData<WhiteboardDirectoryEntry[]>(directoryKey(database), prev =>
          prev?.map(item =>
            item.id === boardId ? { ...item, activeWhiteboardContentId: pageId } : item
          )
        );
        try {
          await commands.rememberWhiteboardPage(boardId, pageId);
        } catch (error) {
          void client.invalidateQueries({ queryKey: tabsKey(database, boardId) });
          void client.invalidateQueries({ queryKey: detailKey(database, boardId) });
          void client.invalidateQueries({ queryKey: listKey(database) });
          throw error;
        }
      },

      /** 新建空白页并设为当前页，返回新页 id */
      async add(name: string): Promise<number> {
        const page = await addSubWhiteboard(boardId, name, EMPTY_PAGE_DATA);
        setBoard(await setActiveSubWhiteboard(boardId, page.id));
        return page.id;
      },

      async rename(pageId: number, name: string) {
        const page = await renameSubWhiteboard(pageId, name);
        // 画布正在用的页缓存也要改名，否则下次保存会把旧名写回去
        client.setQueryData<WhiteboardPageHeader>(contentKey(database, pageId), prev =>
          prev ? { ...prev, name: page.name } : prev
        );
        await refetch();
      },

      /** 复制一页，返回副本 id（调用前先让画布 flush，副本才拿得到最新内容） */
      async duplicate(pageId: number): Promise<number> {
        const board = await duplicateSubWhiteboard(boardId, pageId);
        setBoard(board);
        return board.activeWhiteboardContentId ?? pageId;
      },

      async remove(pageId: number) {
        await deleteSubWhiteboard(boardId, pageId);
        client.removeQueries({ queryKey: contentKey(database, pageId) });
        await refetch();
      },

      async reorder(orderedIds: number[]) {
        // 先乐观排好，页签不跳回原位
        client.setQueryData<WhiteboardDirectoryEntry>(tabsKey(database, boardId), prev => {
          if (!prev) return prev;
          const byId = new Map(prev.whiteboardContentList.map(p => [p.id, p]));
          return {
            ...prev,
            whiteboardContentIds: orderedIds,
            whiteboardContentList: orderedIds.flatMap(id => byId.get(id) ?? []),
          };
        });
        setBoard(await reorderSubWhiteboard(boardId, orderedIds));
      },
    };
  }, [client, database, boardId, commands]);
}

/* ───────── 引用 ───────── */

/** 引用该白板的项目名称（删除确认用）；项目条目不在任何项目里时不计 */
export function useWhiteboardRefs(id: number | null) {
  const database = useSettingStore(state => state.setting.database.active);
  return useQuery({
    queryKey: ["whiteboards", "refs", database, id],
    enabled: id !== null && hasBridge,
    staleTime: 0,
    queryFn: async () => {
      if (id === null) return [];
      const items = await getProjectItemByRef("white-board", id);
      const projectIds = [...new Set(items.flatMap(item => item.projects ?? []))];
      const projects = await Promise.allSettled(projectIds.map(pid => getProjectById(pid)));
      return projects.flatMap(r => (r.status === "fulfilled" && r.value ? [r.value.title] : []));
    },
  });
}

/** 某一页所属的白板（旧的按页嵌入、问题材料等只记了页 id）；独立页为 null，传 null 不查询 */
export function useWhiteboardOwner(contentId: number | null) {
  const database = useSettingStore(state => state.setting.database.active);
  const enabled = contentId !== null && hasBridge;
  const connectionId = useDatabaseConnectionId(database);
  const query = useDatabaseQuery(
    whiteboardReads,
    { databaseName: database, connectionId },
    {
      queryKey: ["whiteboards", "owner", database, contentId],
      queryFn: commands =>
        contentId === null ? null : commands.getWhiteboardByContentId(contentId),
      enabled,
    }
  );
  return { owner: query.data ?? null, loading: enabled && query.isPending };
}

/* ───────── 单页画布 ───────── */

export function useWhiteboardContent(id: ContentEntityTarget) {
  const database = useSettingStore(state => state.setting.database.active);
  const queryClient = useQueryClient();
  const queryKey = contentKey(database, id);
  const connectionId = useDatabaseConnectionId(database);
  const query = useDatabaseQuery(
    whiteboardReads,
    { databaseName: database, connectionId },
    { queryKey, queryFn: commands => commands.getWhiteboardPageHeader(id) }
  );
  const save = useMutation({
    scope: { id: `whiteboard-content-${database}-${contentTargetKey(id)}` },
    mutationFn: (content: Parameters<typeof updateWhiteboardContent>[0]) => {
      if (useSettingStore.getState().setting.database.active !== database) {
        throw new Error("数据库已切换，取消旧白板写入");
      }
      return updateWhiteboardContent(content);
    },
    onSuccess: content => {
      queryClient.setQueryData(queryKey, content);
      // 画布保存是高频操作（拖动停 400ms 即落库）：失效整表会让侧栏/列表随每次停顿全量重拉，
      // 与画布渲染争抢主线程。改为就地 patch 该页的元素数与更新时间；页内元素结构（缩略示意图）
      // 留待列表自然刷新（staleTime / 窗口焦点）时更新。
      queryClient.setQueryData<WhiteboardItem[]>(listKey(database), prev =>
        prev?.map(item => {
          const page = item.pages.find(p => p.id === content.id);
          if (!page) return item;
          const elementCount = content.data.children?.length ?? 0;
          return {
            ...item,
            updateTime: Math.max(item.updateTime, content.updateTime),
            elementCount: item.elementCount - page.elementCount + elementCount,
            pages: item.pages.map(p =>
              p.id === content.id ? { ...p, elementCount, updateTime: content.updateTime } : p
            ),
          };
        })
      );
    },
    onError: () => toast.error("白板保存失败，请重试"),
  });
  return { ...query, save };
}

/* ───────── 共享 ───────── */

/** 共享绑定与未完成的发布/升级；与文档客户端挂接远端同步共用同一份缓存。 */
export function useWhiteboardShareStatus(documentId: string | undefined) {
  const database = useSettingStore(state => state.setting.database.active);
  return useQuery({
    queryKey: whiteboardShareStatusKey(database, documentId ?? ""),
    // enabled 已保证 queryFn 执行时 documentId 就绪，此守卫仅为类型收窄
    queryFn: () => {
      if (!documentId) throw new Error("共享状态查询缺少 documentId");
      return readWhiteboardShareStatus(database, documentId);
    },
    enabled: hasBridge && Boolean(documentId),
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
}
