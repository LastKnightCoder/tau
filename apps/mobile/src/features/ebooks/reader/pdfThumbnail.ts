export async function pdfThumbnail(
  doc: import("@embedpdf/engine").LocalDocumentHandle,
  page?: import("@embedpdf/engine").PageLayout,
  longestSide = 448
) {
  if (!page) return null;
  try {
    // WKWebView 的 WebP 编码可能回退为 PNG，扫描件因此超出封面缓存预算。
    const { width, height, data } = await doc.page(page.ref).render.raw({
      viewport: {
        kind: "scale",
        scale: longestSide / Math.max(page.size.width, page.size.height),
      },
      rotation: page.rotation,
    });
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.putImageData(new ImageData(new Uint8ClampedArray(data), width, height), 0, 0);
    return canvas.toDataURL("image/jpeg", 0.76);
  } catch {
    return null;
  }
}
