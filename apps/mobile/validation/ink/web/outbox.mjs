// A WebView may be killed while the host is committing the head edit. Only
// transaction completion makes the new base and all remaining edits visible together.
const databases = new Map();

export function openOutbox(namespace) {
  if (!databases.has(namespace)) {
    const opening = new Promise((resolve, reject) => {
      const request = indexedDB.open("tau-ink-" + namespace, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("pending");
      request.onerror = () => reject(Error("无法打开待恢复的手写编辑"));
      request.onblocked = () => reject(Error("旧页面仍在使用手写编辑"));
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
    });
    databases.set(namespace, opening);
    opening.catch(() => databases.delete(namespace));
  }
  return databases.get(namespace);
}

export function transaction(db, key, next) {
  return new Promise((resolve, reject) => {
    const reading = next === undefined;
    const tx = reading
      ? db.transaction("pending")
      : db.transaction("pending", "readwrite", { durability: next ? "strict" : "relaxed" });
    const store = tx.objectStore("pending");
    const request = reading ? store.get(key) : next ? store.put(next, key) : store.delete(key);
    tx.oncomplete = () => resolve(reading ? request.result : undefined);
    tx.onabort = () => reject(Error("暂存失败，请保留页面，清理空间后重试"));
  });
}
