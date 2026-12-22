import { toast } from "../../components/toast";
import { ebooksT } from "./i18n";

export async function copyReaderText(text: string, success: string) {
  try {
    if (!text.trim()) throw new Error("EMPTY_CLIPBOARD");
    await navigator.clipboard.writeText(text);
    toast.success(success);
  } catch {
    toast.error(ebooksT("copyFailed"));
  }
}

async function readPng(src: string) {
  const response = await fetch(src);
  if (!response.ok) throw new Error("IMAGE_LOAD");
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("IMAGE_CONTEXT");
    context.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(png => (png ? resolve(png) : reject(new Error("IMAGE_ENCODE"))), "image/png")
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}

export async function copyReaderImage({ src, alt }: { src: string; alt: string }) {
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    // WebKit 要求在用户手势内调用 write，图片解码可由 ClipboardItem 等待。
    const data = readPng(src);
    void data.catch(() => undefined);
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": data })]);
      toast.success(ebooksT("reading.pngCopied"));
      return;
    } catch {
      /* 可以改为复制插图说明。 */
    }
  }
  const description = alt.trim();
  if (!description || /^(blob:|data:)/i.test(description) || description === src) {
    toast.error(ebooksT("copyFailed"));
    return;
  }
  await copyReaderText(description, ebooksT("reading.altCopied"));
}
