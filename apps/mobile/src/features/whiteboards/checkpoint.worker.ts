import type { ContentWriteContext } from "../../services/content-write-context";
import { candidate } from "./checkpoint";

type Payload = Awaited<ReturnType<typeof candidate>>;
export interface EncodeRequest {
  args: Parameters<typeof candidate>;
  binaryContext?: ContentWriteContext;
}
export type EncodedCheckpoint = Pick<Payload, "state" | "additions"> & {
  request: { payload: Payload } | ArrayBuffer;
};
export type CheckpointReply = EncodedCheckpoint | { error: string };

self.onmessage = async ({ data }: MessageEvent<EncodeRequest>) => {
  try {
    const payload = await candidate(...data.args);
    const { state, additions } = payload;
    if (data.binaryContext) {
      const json = JSON.stringify({ context: data.binaryContext, payload });
      const request = new TextEncoder().encode(json).buffer;
      self.postMessage({ request, state, additions } satisfies EncodedCheckpoint, {
        transfer: [request],
      });
    } else {
      self.postMessage({ request: { payload }, state, additions } satisfies EncodedCheckpoint);
    }
  } catch (error) {
    self.postMessage({
      error: error instanceof Error ? error.message : "白板保存计算失败",
    } satisfies CheckpointReply);
  }
};
