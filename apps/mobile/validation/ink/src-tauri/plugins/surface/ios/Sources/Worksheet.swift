import Tauri
import UIKit

// 输入仅为随验证包分发的固定练习纸。页号从 1 开始，输出空间为裁切后的页。
func renderWorksheet(_ input: String, number: Int) -> JsonObject? {
  guard (1...100).contains(number), input.utf8.count <= 131072,
    let data = Data(base64Encoded: input),
    let provider = CGDataProvider(data: data as CFData), let book = CGPDFDocument(provider),
    [2, 100].contains(book.numberOfPages), number <= book.numberOfPages,
    let page = book.page(at: number)
  else { return nil }
  let crop = page.getBoxRect(.cropBox)
  guard crop.width == 960, crop.height == 500 else { return nil }
  let rect = CGRect(x: 0, y: 0, width: 1920, height: 1000)
  let format = UIGraphicsImageRendererFormat()
  format.scale = 1
  format.opaque = true
  let raster = UIGraphicsImageRenderer(bounds: rect, format: format).pngData { renderer in
    let ctx = renderer.cgContext
    ctx.translateBy(x: 0, y: rect.height)
    ctx.scaleBy(x: rect.width / crop.width, y: -rect.height / crop.height)
    ctx.translateBy(x: -crop.minX, y: -crop.minY)
    ctx.drawPDFPage(page)
  }
  return [
    "png": raster.base64EncodedString(), "width": crop.width, "height": crop.height,
    "number": number,
  ]
}
