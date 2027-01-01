import { invoke, isElectron } from "@/electron";
import { withModule } from "./module-init";

export async function recognizeInk(png: Uint8Array): Promise<string> {
  if (!isElectron) throw new Error("手写识别仅在桌面客户端可用");
  return withModule("plugin-local", () => invoke<string>("plugin-local:ink-ocr", png));
}
