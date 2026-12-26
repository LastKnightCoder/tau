import {
  base64ToBytes,
  imageMimeFromBytes,
  inkDigest,
  INK_PACK_BYTES,
  type WhiteboardTransfer,
} from "@tau/collaboration";
import { collabResource, readResourceBytes } from "../../services/tauri";

type Asset = { path: string; name: string; mime: string };
export type RoomReader = (
  ref: string,
  byFile?: boolean
) => Promise<{ name: string; mime: string; bytes: Uint8Array<ArrayBuffer> }>;

export function inkFiles(transfer: WhiteboardTransfer) {
  const files = new Set<string>();
  function visit(nodes: WhiteboardTransfer["pages"][number]["elements"]) {
    for (const { data, children } of nodes) {
      if (data.byFile === true && typeof data.source === "string") files.add(data.source);
      visit(children);
    }
  }
  for (const page of transfer.pages) visit(page.elements);
  return files;
}

export function roomReader(
  context: { serverUrl: string; documentId: string },
  check: () => void,
  cached = false
): RoomReader {
  return async (ref, byFile = false) => {
    check();
    const file = await collabResource<Asset>(
      context,
      cached ? "cached" : "describe",
      [ref],
      byFile
    );
    check();
    const bytes = base64ToBytes(await readResourceBytes(file.path));
    check();
    if (
      byFile &&
      (bytes.length > INK_PACK_BYTES ||
        !bytes.length ||
        file.name !== (await inkDigest(bytes)) + ".ink")
    )
      throw new Error("手写原件无法核对，原稿已保留");
    return { name: file.name, mime: imageMimeFromBytes(bytes) ?? file.mime, bytes };
  };
}
