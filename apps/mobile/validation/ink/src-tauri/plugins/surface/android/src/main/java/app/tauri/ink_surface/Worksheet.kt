package app.tauri.ink_surface

import android.content.Context
import android.graphics.Bitmap
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import android.util.Base64
import java.io.ByteArrayOutputStream
import java.io.File

fun renderWorksheet(context: Context, input: String, number: Int): Map<String,Any> {
    require(number in 1..100 && input.length <= 131072)
    val file = File.createTempFile("worksheet-", ".pdf", context.cacheDir)
    try {
        file.writeBytes(Base64.decode(input, Base64.DEFAULT))
        val fd = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
        fd.use {
            PdfRenderer(fd).use { book ->
                require((book.pageCount == 2 || book.pageCount == 100) && number <= book.pageCount)
                book.openPage(number-1).use { page ->
                    val bitmap = Bitmap.createBitmap(1920,1000,Bitmap.Config.ARGB_8888)
                    try {
                        page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                        val output = ByteArrayOutputStream()
                        check(bitmap.compress(Bitmap.CompressFormat.PNG,100,output))
                        return mapOf("png" to Base64.encodeToString(output.toByteArray(),Base64.NO_WRAP),
                                     "width" to page.width,"height" to page.height,"number" to number)
                    } finally {
                        bitmap.recycle()
                    }
                }
            }
        }
    } finally {
        file.delete()
    }
}
