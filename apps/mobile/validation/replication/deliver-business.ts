import { Buffer } from "@tau/database-replication/bytes";
import type { ReplicaEndpoint } from "@tau/database-replication/transport";

// 两端都先收到较新的包，再重复投递同一批原件，避免把有序送达当成收敛条件。
export async function deliverBusinessChanges(
  endpoint: Pick<ReplicaEndpoint, "receive" | "receiveBatch" | "protocolEpoch">,
  frames: readonly string[]
) {
  if (!frames.length) throw new Error("缺少设备新增的发布帧");
  for (const order of [[...frames].reverse(), frames]) {
    let group: Uint8Array[] = [];
    let size = 0;
    const flush = async () => {
      if (!group.length) return;
      const statuses =
        group.length === 1 || !endpoint.receiveBatch
          ? [await endpoint.receive(group[0], endpoint.protocolEpoch)]
          : await endpoint.receiveBatch(group, endpoint.protocolEpoch);
      if (statuses.length !== group.length || statuses.some(s => s !== "known"))
        throw new Error("设备未接纳全部发布帧");
      group = [];
      size = 0;
    };
    for (const text of order) {
      const bytes = Buffer.from(text, "base64");
      if (!endpoint.receiveBatch || group.length === 16 || size + bytes.length > 1024 * 1024)
        await flush();
      group.push(bytes);
      size += bytes.length;
    }
    await flush();
  }
}
