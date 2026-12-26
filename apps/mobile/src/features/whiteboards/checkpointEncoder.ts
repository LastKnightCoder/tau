import type { ContentWriteContext } from "../../services/content-write-context";
import type { CheckpointReply, EncodedCheckpoint, EncodeRequest } from "./checkpoint.worker";

// 每个个人白板沿用现有串行写入队列。计算线程只处理副本，不持有库连接或提交权限。
export class CheckpointEncoder {
  private worker?: Worker;
  private cancel?: () => void;
  private idle?: ReturnType<typeof setTimeout>;

  constructor(private readonly context: ContentWriteContext) {}

  async encode(...args: EncodeRequest["args"]): Promise<EncodedCheckpoint> {
    if (this.cancel) throw new Error("上一批白板保存尚未完成");
    clearTimeout(this.idle);
    const worker = (this.worker ??= new Worker(new URL("./checkpoint.worker.ts", import.meta.url), {
      type: "module",
    }));
    const [base, update, staged] = args;
    const { state, version, standalone } = base;
    // iOS 可直接传输二进制请求体。Android 的 WebView 消息通道仍使用对象参数。
    const job: EncodeRequest = {
      args: [{ state, version, standalone }, update, staged],
      binaryContext: import.meta.env.TAURI_ENV_PLATFORM === "ios" ? this.context : undefined,
    };
    return new Promise((resolve, reject) => {
      this.cancel = () => reject(new Error("白板保存计算中断，草稿已保留"));
      worker.onerror = worker.onmessageerror = () => this.close();
      worker.onmessage = ({ data }: MessageEvent<CheckpointReply>) => {
        worker.onmessage = worker.onerror = worker.onmessageerror = null;
        this.cancel = undefined;
        this.idle = setTimeout(() => this.close(), 30_000);
        if ("error" in data) reject(new Error(data.error));
        else resolve(data);
      };
      try {
        // 原始增量仍属于待写队列，冲突时需要原样重放。
        worker.postMessage(job);
      } catch {
        this.close();
      }
    });
  }

  close() {
    clearTimeout(this.idle);
    this.cancel?.();
    this.cancel = undefined;
    this.worker?.terminate();
    this.worker = undefined;
  }
}
