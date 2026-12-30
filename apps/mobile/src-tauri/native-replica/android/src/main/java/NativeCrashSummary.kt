package app.tauri.replica_work

import com.google.protobuf.CodedInputStream
import org.json.JSONArray
import org.json.JSONObject
import java.io.InputStream

private const val MAX_TRACE_BYTES = 8 * 1024 * 1024

// Android debuggerd/proto/tombstone.proto。只解码信号和崩溃线程的相对栈帧，跳过内存、日志及自由文本。
private inline fun CodedInputStream.fields(read: (Int) -> Unit) {
  while (true) {
    val tag = readTag()
    if (tag == 0) return
    require((tag and 7) != 3 && (tag and 7) != 4)
    read(tag)
  }
}

private inline fun CodedInputStream.message(read: (Int) -> Unit) {
  val limit = pushLimit(readRawVarint32())
  fields(read)
  require(bytesUntilLimit == 0)
  popLimit(limit)
}

private fun CodedInputStream.frame(): JSONObject {
  var module = "other"
  var offset = 0L
  message { tag ->
    when (tag) {
      8 -> offset = readUInt64() // rel_pc，禁止读取绝对 pc 和 sp。
      50 -> {
        val size = readRawVarint32()
        if (size > 1024) {
          skipRawBytes(size)
          return@message
        }
        val path = String(readRawBytes(size), Charsets.UTF_8)
        module = when (path.substringAfterLast('/').substringAfterLast('!')) {
          "libmobile_lib.so" -> "tau"
          "libwebviewchromium.so", "libmonochrome.so", "libmonochrome_64.so",
          "libtrichrome.so", "libwebviewchromium_plat_support.so" -> "webview"
          "libsqlite.so", "libsqlite3.so" -> "sqlite"
          "libpdfium.so" -> "pdfium"
          "libc.so" -> "libc"
          "libart.so" -> "art"
          "base.apk" -> if (path.contains("/com.google.android.trichromelibrary") ||
            path.contains("/com.google.android.webview") || path.contains("/com.android.webview"))
            "webview" else "other"
          else -> "other"
        }
      }
      else -> skipField(tag)
    }
  }
  val result = JSONObject().put("module", module)
  if (module != "other" && offset in 0..0xffffffffL) result.put("relPc", offset)
  return result
}

internal fun nativeCrashSummary(stream: InputStream, pid: Int): JSONObject {
  val input = CodedInputStream.newInstance(stream)
  input.setSizeLimit(MAX_TRACE_BYTES)
  var process = 0
  var tid = 0
  val threads = mutableMapOf<Int, JSONArray>()
  val result = JSONObject()
  input.fields { tag ->
    when (tag) {
      40 -> process = input.readUInt32()
      48 -> tid = input.readUInt32()
      82 -> input.message { signal ->
        when (signal) {
          8 -> result.put("signal", input.readInt32())
          24 -> result.put("code", input.readInt32())
          else -> input.skipField(signal)
        }
      }
      130 -> {
        // threads 是 map，字段顺序不保证，不能默认首个线程就是崩溃线程。
        var key = 0
        val frames = JSONArray()
        input.message { entry ->
          when (entry) {
            8 -> key = input.readUInt32()
            18 -> {
              if (key != 0 && tid != 0 && key != tid) input.skipField(entry)
              else input.message { thread ->
                if (thread == 34 && frames.length() < 12) frames.put(input.frame())
                else input.skipField(thread)
              }
            }
            else -> input.skipField(entry)
          }
        }
        if (key != 0 && frames.length() > 0 && (tid == 0 || key == tid)) {
          require(threads.size < 256)
          threads[key] = frames
        }
      }
      else -> input.skipField(tag)
    }
  }
  require(process == pid && tid > 0 && input.totalBytesRead < MAX_TRACE_BYTES)
  return result.put("state", "parsed").put("mainThread", tid == pid).put("frames", threads[tid])
}
