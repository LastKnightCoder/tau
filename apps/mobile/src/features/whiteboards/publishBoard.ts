import {
  createWhiteboardBaseline,
  isVideoResource,
  whiteboardPublicationScope,
  mapTransferResources,
  type WhiteboardTransfer,
} from "@tau/collaboration";
import * as Y from "yjs";
import { collabResource, uploadResource } from "../../services/tauri";
import { assertContentWriteContext } from "../../services/content-write-context";
import { collaborationManager as manager } from "../collaboration/core/manager";
import { inkFiles } from "./roomAssets";
import { activateBinding, bindingForBoard } from "./roomBinding";
import { createDocument } from "../collaboration/core/rest";
import { hash, openRoomStore, read } from "./roomJournal";
import type { MobileBoardSession } from "./session";

type Publication = {
  operationId: string;
  roomId?: string;
  bundle: WhiteboardTransfer;
  mapping: Record<string, string>;
  state?: Uint8Array;
};
export async function publishBoard(session: MobileBoardSession, pageIds: string[]) {
  if (session.room || session.client.doc.share.has("meta"))
    throw new Error("已共享的白板不能再次发布");
  await session.client.flush();
  const existing = await bindingForBoard(session.identity);
  if (existing) return (await activateBinding(existing, session.context)).roomId;
  const snapshot = session.client.model.read();
  if (snapshot.recovery.length || snapshot.pages.some(page => page.recovery.length))
    throw new Error("请先处理白板恢复区再发起共享");
  const original = Y.encodeStateAsUpdate(session.client.doc);
  const bundle = whiteboardPublicationScope(
    session.client.model,
    session.identity.documentId,
    pageIds
  );
  if (
    Object.values(bundle.contracts).some(row =>
      ["host.whiteboard.recovery", "tau.recovery"].includes(row.owner)
    )
  )
    throw new Error("请选择不包含旧版恢复元素的页面");
  await manager.whenReady();
  const { serverUrl, deviceId } = manager;
  if (!deviceId || manager.stopped) throw new Error("协作暂不可用");
  function check() {
    assertContentWriteContext(session.context);
    if (
      session.client.isDisposed ||
      manager.deviceId !== deviceId ||
      manager.serverUrl !== serverUrl ||
      manager.stopped
    )
      throw new Error("白板已关闭或协作身份已变化");
  }
  check();
  const key = JSON.stringify([
    serverUrl,
    deviceId,
    session.identity,
    await hash(new TextEncoder().encode(JSON.stringify(bundle))),
  ]);
  const db = await openRoomStore();
  try {
    const previous: Publication | undefined = await read(
      db.transaction("publications").objectStore("publications").get(key)
    );
    const job = previous ?? { operationId: crypto.randomUUID(), bundle, mapping: {} };
    const save = () =>
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction("publications", "readwrite", { durability: "strict" });
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error ?? new Error("请重试发布"));
        const store = tx.objectStore("publications");
        if (!previous && !job.roomId) store.add(job, key);
        else store.put(job, key);
      });
    if (!previous) await save();
    if (!job.roomId) {
      check();
      const room = await createDocument(serverUrl, job.operationId);
      if (room.status === "closed") throw new Error("此白板共享已结束");
      job.roomId = room.id;
      await save();
    }
    const documentId = job.roomId,
      collaboration = { serverUrl, documentId };
    if (!job.state) {
      const files = inkFiles(job.bundle);
      for (const ref of job.bundle.resources) {
        if (!/^tau-(?:collab-|resource:)/.test(ref) || job.mapping[ref]) continue;
        check();
        const file = await session.readResource(ref, undefined, files.has(ref) ? "ink" : undefined);
        if (isVideoResource(file.name, file.mime) || file.size > 25 * 1024 * 1024)
          throw new Error("本机视频或超过 25 MB 的附件无法发布，请调整页面范围");
        const bytes = await file.read(0, file.size);
        if (files.has(ref) && file.name !== (await hash(bytes)) + ".ink")
          throw new Error("手写原件无法核对，原稿已保留");
        check();
        job.mapping[ref] = await uploadResource({
          whiteboardUpload: "publication",
          fileName: file.name,
          mimeType: file.mime,
          content: new File([Uint8Array.from(bytes)], file.name, { type: file.mime }),
          collaboration,
        });
        await save();
      }
      check();
      await collabResource(collaboration, "flush");
      const doc = await createWhiteboardBaseline(mapTransferResources(job.bundle, job.mapping), {
        documentId,
        baselineId: crypto.randomUUID(),
        epoch: 0,
      });
      try {
        job.state = Y.encodeStateAsUpdate(doc);
        await save();
      } finally {
        doc.destroy();
      }
    }
    check();
    await activateBinding(
      {
        serverUrl,
        deviceId,
        roomId: documentId,
        identity: session.identity,
        original,
        pageIds,
        sourceHash: await hash(original),
        mapping: job.mapping,
        publishing: { key, state: job.state },
      },
      session.context,
      true
    );
    check();
    return documentId;
  } finally {
    db.close();
  }
}
