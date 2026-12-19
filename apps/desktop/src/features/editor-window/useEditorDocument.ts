import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useRafInterval, useUnmount } from "ahooks";
import {
  bindDatabaseCommands,
  getDatabaseConnection,
  getWindowDatabaseConnection,
  getWindowReadConnection,
  subscribeWindowReads,
  type CommandScope,
} from "@/services/command-context";
import useSettingStore from "@/stores/useSettingStore";
import {
  metadataSignature,
  type DocumentDriver,
  type DocumentFields,
  type EditorDocument,
} from "./documentDrivers";

export type DocumentStatus = "loading" | "ready" | "missing" | "error";
export type SaveState = "saved" | "saving" | "error";

export interface EditorDocumentScope {
  databaseName?: string;
  connectionId?: string;
}

export interface UseEditorDocumentOptions {
  scope?: EditorDocumentScope;
}

const SAVE_INTERVAL_MS = 500;
const normalizeDatabaseName = (name?: string) => (name ?? "").replace(/\.db$/, "");

function isDocumentScopeCurrent(scope: CommandScope | undefined): boolean {
  if (!scope?.databaseName && !scope?.connectionId) return true;
  if (scope.connectionId) {
    const readConnection = getWindowReadConnection(scope.databaseName);
    return Boolean(readConnection && readConnection.connectionId === scope.connectionId);
  }
  const currentConnection = getWindowDatabaseConnection();
  if (currentConnection) {
    if (
      normalizeDatabaseName(currentConnection.databaseName) !==
      normalizeDatabaseName(scope.databaseName)
    ) {
      return false;
    }
    if (!getWindowReadConnection(scope.databaseName)) return false;
  }
  const activeDatabase = useSettingStore.getState().setting.database.active;
  if (
    activeDatabase &&
    normalizeDatabaseName(activeDatabase) !== normalizeDatabaseName(scope.databaseName)
  ) {
    return false;
  }
  return true;
}

/**
 * 编辑窗口的文档状态：加载、本地编辑态、定时落库（无变化跳过）、跨实例同步。
 * 绑定创建时的资料库连接作用域，切库或同名库连接换代后立即阻断读写，避免旧数据写入新连接。
 * 窗口重新获得焦点时回查一次：文档在别处被删除时切到 missing，恢复后自动回到 ready。
 */
export function useEditorDocument(
  driver: DocumentDriver<unknown, string>,
  id: number,
  options?: UseEditorDocumentOptions
) {
  const [entity, setEntity] = useState<unknown>(null);
  const [status, setStatus] = useState<DocumentStatus>("loading");
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const entityRef = useRef<unknown>(null);
  const statusRef = useRef<DocumentStatus>("loading");
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const savedSignature = useRef("");

  const explicitDb = options?.scope?.databaseName;
  const explicitConnectionId = options?.scope?.connectionId;

  const capturedScope = useMemo<CommandScope | undefined>(() => {
    if (options?.scope) {
      const databaseName = explicitDb;
      const connectionId =
        explicitConnectionId ??
        (databaseName ? getDatabaseConnection(databaseName)?.connectionId : undefined);
      return databaseName || connectionId ? { databaseName, connectionId } : undefined;
    }
    const readConn = getWindowReadConnection() ?? getWindowDatabaseConnection();
    if (readConn) {
      return { databaseName: readConn.databaseName, connectionId: readConn.connectionId };
    }
    const activeDb = useSettingStore.getState().setting.database.active;
    if (activeDb) {
      return {
        databaseName: activeDb,
        connectionId: getDatabaseConnection(activeDb)?.connectionId,
      };
    }
    return undefined;
    // 隐式连接只在切换文档时重新捕获，旧窗口不能跟随同名库重新绑定。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [driver, id, explicitDb, explicitConnectionId]);

  const readable = useSyncExternalStore(subscribeWindowReads, getWindowReadConnection);
  const connected = isDocumentScopeCurrent(capturedScope);
  const paused =
    !readable && getWindowDatabaseConnection()?.connectionId === capturedScope?.connectionId;

  const boundDriver = useMemo(() => {
    const raw = {
      load: (targetId: number) => driver.load(targetId),
      save: (value: unknown) => driver.save(value),
    };
    return capturedScope ? bindDatabaseCommands(raw, capturedScope) : raw;
  }, [driver, capturedScope]);

  const bus = useMemo(() => driver.createBus(), [driver]);
  const signatureOf = useCallback(
    (value: unknown) => (driver.signature ?? metadataSignature)(value),
    [driver]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 同一宿主编号也可能被重新分配，首次成功读取后固定实体和正文身份。
  const identity = useRef<Pick<
    EditorDocument,
    "id" | "contentId" | "createTime" | "contentCreatedAt"
  > | null>(null);
  const activeDriver = useRef(boundDriver);
  const saving = useRef<Promise<void> | null>(null);
  const matches = useCallback(
    (value: unknown) => {
      const next = driver.toDocument(value);
      const expected = identity.current;
      return (
        next.id === id &&
        (!expected ||
          (next.contentId === expected.contentId &&
            next.createTime === expected.createTime &&
            (expected.contentCreatedAt === undefined ||
              next.contentCreatedAt === undefined ||
              next.contentCreatedAt === expected.contentCreatedAt)))
      );
    },
    [driver, id]
  );

  const revoke = useCallback((reason: "missing" | "error") => {
    loadSeqRef.current += 1;
    entityRef.current = null;
    statusRef.current = reason;
    setEntity(null);
    setStatus(reason);
  }, []);

  const reload = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (
        !mountedRef.current ||
        activeDriver.current !== boundDriver ||
        !isDocumentScopeCurrent(capturedScope)
      )
        return;
      const read = getWindowReadConnection();
      const seq = ++loadSeqRef.current;
      const live = () =>
        mountedRef.current &&
        seq === loadSeqRef.current &&
        read === getWindowReadConnection() &&
        isDocumentScopeCurrent(capturedScope);
      if (!opts?.silent && statusRef.current !== "ready") setStatus("loading");
      try {
        const loaded = await boundDriver.load(id);
        if (!live()) return;
        if (!loaded || !matches(loaded)) {
          revoke("missing");
          return;
        }
        if (statusRef.current === "ready" && entityRef.current) return;
        const { contentId, createTime, contentCreatedAt } = driver.toDocument(loaded);
        identity.current = { id, contentId, createTime, contentCreatedAt };
        entityRef.current = loaded;
        savedSignature.current = signatureOf(loaded);
        statusRef.current = "ready";
        setEntity(loaded);
        setStatus("ready");
        setSaveState("saved");
      } catch (error) {
        if (!live()) return;
        console.error(`[editor-window] 加载${driver.defaultTitlePrefix}失败:`, error);
        if (!opts?.silent || statusRef.current !== "ready") revoke("error");
      }
    },
    [boundDriver, capturedScope, driver, id, matches, revoke, signatureOf]
  );

  useEffect(() => {
    activeDriver.current = boundDriver;
    identity.current = null;
    entityRef.current = null;
    saving.current = null;
    savedSignature.current = "";
    statusRef.current = "loading";
    setEntity(null);
    setStatus("loading");
    setSaveState("saved");
    return () => {
      loadSeqRef.current += 1;
    };
  }, [boundDriver]);

  useEffect(() => {
    if (connected) void reload();
    else if (!paused) revoke("missing");
  }, [connected, paused, readable, reload, revoke]);

  useEffect(
    () =>
      bus.subscribe(id, remote => {
        if (!isDocumentScopeCurrent(capturedScope) || statusRef.current !== "ready") return;
        if (!matches(remote)) {
          revoke("missing");
          return;
        }
        const previous = entityRef.current;
        if (!previous || signatureOf(previous) !== savedSignature.current) return;
        savedSignature.current = signatureOf(remote);
        const next = driver.withFields(remote, { content: driver.toDocument(previous).content });
        entityRef.current = next;
        setEntity(next);
      }),
    [bus, capturedScope, driver, id, matches, revoke, signatureOf]
  );

  useEffect(() => {
    const onFocus = () => void reload({ silent: true });
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [reload]);

  const persist = useCallback(async () => {
    const live = () =>
      activeDriver.current === boundDriver &&
      isDocumentScopeCurrent(capturedScope) &&
      statusRef.current === "ready";
    if (!live()) return;
    if (saving.current) {
      if (mountedRef.current) return;
      // 卸载时等上一笔提交结束，最后一次修改仍须落在原连接。
      await saving.current;
      if (!live()) return;
    }
    const current = entityRef.current;
    if (!current) return;
    const signature = signatureOf(current);
    if (signature === savedSignature.current) return;
    if (mountedRef.current) setSaveState("saving");
    const expected = identity.current;
    const submit = async () => {
      try {
        const saved = await boundDriver.save(current);
        if (!live() || identity.current !== expected) return;
        if (!saved || !matches(saved)) {
          if (mountedRef.current) {
            revoke("error");
            setSaveState("error");
          } else {
            statusRef.current = "error";
          }
          return;
        }
        savedSignature.current = signature;
        bus.publish(saved);
        if (mountedRef.current) setSaveState("saved");
      } catch (error) {
        console.error(`[editor-window] 保存${driver.defaultTitlePrefix}失败:`, error);
        if (mountedRef.current && live()) setSaveState("error");
      }
    };
    const pending = submit();
    saving.current = pending;
    await pending;
    if (saving.current === pending) saving.current = null;
  }, [boundDriver, bus, capturedScope, driver.defaultTitlePrefix, matches, revoke, signatureOf]);

  useRafInterval(() => void persist(), SAVE_INTERVAL_MS);
  useUnmount(() => void persist());

  const updateFields = useCallback(
    (fields: DocumentFields, releasing = false) => {
      if (activeDriver.current !== boundDriver || !isDocumentScopeCurrent(capturedScope)) return;
      const previous = entityRef.current;
      if (!previous || statusRef.current !== "ready") return;
      const next = driver.withFields(previous, fields);
      entityRef.current = next;
      if (!releasing) setEntity(next);
    },
    [boundDriver, capturedScope, driver]
  );

  const document = useMemo(() => (entity ? driver.toDocument(entity) : null), [driver, entity]);
  const visibleStatus: DocumentStatus = !connected
    ? paused
      ? "loading"
      : "missing"
    : activeDriver.current !== boundDriver
      ? "loading"
      : status;
  return {
    document: visibleStatus === "ready" ? document : null,
    status: visibleStatus,
    saveState,
    updateFields,
    reload,
  };
}
