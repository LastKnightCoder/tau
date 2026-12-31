import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { resolveLocalMediaSource } from "../../components/editor/localMedia";
import { activeDatabase, databaseReplacementState } from "../../services/database-runtime";
import {
  batchUpdateMediaNotes,
  createMediaNote,
  createMediaNoteTab,
  deleteMediaNotesBatch,
  deleteMediaNoteTab,
  getMediaNoteDetail,
  listMediaNotes,
  mediaNoteChats,
  recordMediaNoteProgress,
  relinkRemoteMediaNote,
  renameMediaNoteTab,
  saveMediaNoteTranscript,
  suppressMediaNoteAutoComplete,
  updateMediaNoteMeta,
  type MediaNoteBatchUpdatePayload,
  type MediaNoteCreatePayload,
  type MediaNoteKind,
  type MediaNoteRef,
  type MediaNoteUpdateMetaPayload,
  type MediaProgressPayload,
  type MediaNoteListResponse,
  type MediaNoteDetailResponse,
  type MediaNoteEntry,
} from "../../services/mediaNotes";

export const mediaNotesListKey = (db: string) => ["mobile", "media-notes", "list", db] as const;
export const mediaNoteDetailKey = (db: string, kind: MediaNoteKind, id: number) =>
  ["mobile", "media-notes", "detail", db, kind, id] as const;

const videoTables = ["video_notes", "video_note_item"];
const audioTables = ["audio_note_sources", "audio_note_entries"];
const projects = ["project_item", "project"];

function useMediaScope() {
  const database = activeDatabase();
  const version = databaseReplacementState(database).version;
  return {
    database,
    version,
    check() {
      if (database !== activeDatabase() || version !== databaseReplacementState(database).version)
        throw new Error("DATABASE_REPLACED");
    },
  };
}

export function useMediaCover(coverPath = ""): string {
  const { database, version, check } = useMediaScope();
  const direct = /^(data:|blob:)/i.test(coverPath);
  const path = direct ? "" : coverPath;
  const { data } = useQuery({
    queryKey: ["mobile", "media-cover", database, version, path],
    enabled: Boolean(path),
    retry: false,
    queryFn: () => {
      check();
      return resolveLocalMediaSource(path, { thumbnail: true });
    },
  });
  return direct ? coverPath : (data ?? "");
}

export function useMediaNotesQuery() {
  const { database: db, check } = useMediaScope();
  return useQuery({
    queryKey: mediaNotesListKey(db),
    queryFn: () => {
      check();
      return listMediaNotes();
    },
    meta: { replicaTables: [...videoTables, ...audioTables, ...projects] },
    staleTime: 10_000,
  });
}

export function useMediaNoteDetailQuery(kind: MediaNoteKind, id: number) {
  const { database: db, check } = useMediaScope();
  return useQuery({
    queryKey: mediaNoteDetailKey(db, kind, id),
    queryFn: () => {
      check();
      return getMediaNoteDetail({ kind, id });
    },
    meta: { replicaTables: [...(kind === "video" ? videoTables : audioTables), ...projects] },
    retry: false,
    enabled: id > 0,
    staleTime: 5_000,
  });
}

export function useMediaNoteChats({ kind, id, createTime }: MediaNoteEntry) {
  const client = useQueryClient();
  const { database, version, check } = useMediaScope();
  const queryKey = ["aiChat", "media", database, version, kind, id, createTime];
  const query = useQuery({
    queryKey,
    queryFn: () => {
      check();
      return mediaNoteChats({ kind, id });
    },
    meta: { replicaTables: ["entity_lineage", "chat_session"] },
  });
  return { query, refresh: () => client.invalidateQueries({ queryKey }) };
}

export function useMediaNoteMutations() {
  const queryClient = useQueryClient();
  const { database: db, check } = useMediaScope();
  const invalidateAll = () => {
    void queryClient.invalidateQueries({ queryKey: ["mobile", "media-notes"] });
  };

  const create = useMutation({
    mutationFn: (payload: MediaNoteCreatePayload) => {
      check();
      return createMediaNote(payload);
    },
    onSuccess: invalidateAll,
  });

  const updateMeta = useMutation({
    mutationFn: (payload: MediaNoteUpdateMetaPayload) => {
      check();
      return updateMediaNoteMeta(payload);
    },
    onSuccess: invalidateAll,
  });

  const relinkRemote = useMutation({
    networkMode: "always",
    mutationFn: (payload: Parameters<typeof relinkRemoteMediaNote>[0]) => {
      check();
      return relinkRemoteMediaNote(payload);
    },
    onSettled: (_, __, { context, kind, id }) => {
      void queryClient.invalidateQueries({ queryKey: mediaNotesListKey(context.database) });
      void queryClient.invalidateQueries({
        queryKey: mediaNoteDetailKey(context.database, kind, id),
      });
    },
  });

  const batchUpdate = useMutation({
    mutationFn: (payload: MediaNoteBatchUpdatePayload) => {
      check();
      return batchUpdateMediaNotes(payload);
    },
    onSuccess: invalidateAll,
  });

  const recordProgress = useMutation({
    scope: { id: "media-progress-" + db },
    mutationFn: (payload: MediaProgressPayload) => {
      check();
      return recordMediaNoteProgress(payload);
    },
    onSuccess: (result, vars) => {
      const patch = (entry: MediaNoteEntry) => ({
        ...entry,
        watchStatus: result.watchStatus,
        lastOpenTime: result.lastOpenTime,
        lastPositionMs: result.lastPositionMs,
        durationMs: result.durationMs,
        autoCompleteSuppressed: result.autoCompleteSuppressed,
      });
      queryClient.setQueryData<MediaNoteDetailResponse>(
        mediaNoteDetailKey(db, vars.kind, vars.id),
        old => old && { ...old, entry: patch(old.entry) }
      );
      queryClient.setQueryData<MediaNoteListResponse>(mediaNotesListKey(db), old => {
        const entry = old?.items.find(e => e.kind === vars.kind && e.id === vars.id);
        if (!entry || !old) return old;
        const counts = { ...old.counts };
        counts[entry.watchStatus]--;
        counts[result.watchStatus]++;
        const items = [patch(entry), ...old.items.filter(e => e !== entry)];
        return {
          ...old,
          counts,
          items,
          continueItems: items.filter(e => e.watchStatus === "watching").slice(0, 3),
        };
      });
    },
  });

  const suppressAutoComplete = useMutation({
    mutationFn: (ref: MediaNoteRef) => {
      check();
      return suppressMediaNoteAutoComplete(ref);
    },
    onSuccess: invalidateAll,
  });

  const saveTranscript = useMutation({
    mutationFn: (payload: Parameters<typeof saveMediaNoteTranscript>[0]) => {
      check();
      return saveMediaNoteTranscript(payload);
    },
    onError: invalidateAll,
    onSuccess: invalidateAll,
  });

  const createNoteTab = useMutation({
    mutationFn: (payload: MediaNoteRef) => {
      check();
      return createMediaNoteTab(payload);
    },
    onSuccess: (created, ref) => {
      queryClient.setQueryData<MediaNoteDetailResponse>(
        mediaNoteDetailKey(db, ref.kind, ref.id),
        old => {
          if (!old || old.noteItems.some(item => item.id === created.id)) return old;
          const noteItems = [...old.noteItems, created];
          return { ...old, entry: { ...old.entry, noteCount: noteItems.length }, noteItems };
        }
      );
      invalidateAll();
    },
  });

  const renameNoteTab = useMutation({
    mutationFn: (payload: { kind: MediaNoteKind; id: number; itemId: number; title: string }) => {
      check();
      return renameMediaNoteTab(payload);
    },
    onSuccess: (updated, ref) => {
      queryClient.setQueryData<MediaNoteDetailResponse>(
        mediaNoteDetailKey(db, ref.kind, ref.id),
        old =>
          old && {
            ...old,
            noteItems: old.noteItems.map(item => (item.id === updated.id ? updated : item)),
          }
      );
      invalidateAll();
    },
  });

  const deleteNoteTab = useMutation({
    mutationFn: (payload: { kind: MediaNoteKind; id: number; itemId: number }) => {
      check();
      return deleteMediaNoteTab(payload);
    },
    onSuccess: (deleted, ref) => {
      if (deleted) {
        queryClient.setQueryData<MediaNoteDetailResponse>(
          mediaNoteDetailKey(db, ref.kind, ref.id),
          old => {
            if (!old) return old;
            const noteItems = old.noteItems.filter(item => item.id !== ref.itemId);
            return { ...old, entry: { ...old.entry, noteCount: noteItems.length }, noteItems };
          }
        );
      }
      invalidateAll();
    },
  });

  const deleteBatch = useMutation({
    mutationFn: (refs: MediaNoteRef[]) => {
      check();
      return deleteMediaNotesBatch(refs);
    },
    onSuccess: () => {
      invalidateAll();
      void queryClient.invalidateQueries({ queryKey: ["projects"] });
    },
  });

  return {
    create,
    updateMeta,
    relinkRemote,
    batchUpdate,
    recordProgress,
    suppressAutoComplete,
    saveTranscript,
    createNoteTab,
    renameNoteTab,
    deleteNoteTab,
    deleteBatch,
  };
}
