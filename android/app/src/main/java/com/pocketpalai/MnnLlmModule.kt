package com.pocketpal

import android.net.Uri
import android.provider.DocumentsContract
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.module.annotations.ReactModule
import com.facebook.react.modules.core.DeviceEventManagerModule
import com.pocketpal.specs.NativeMnnLlmSpec
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.Executors

/**
 * MNN-LLM inference module.
 *
 * Native work runs on a single background executor: loads, generations and
 * releases are serialized there. `stop` runs on the caller thread and only
 * flips an atomic flag inside the native session, so it lands mid-generation
 * instead of queueing behind it.
 */
@ReactModule(name = NativeMnnLlmSpec.NAME)
class MnnLlmModule(reactContext: ReactApplicationContext) :
    NativeMnnLlmSpec(reactContext) {

  private val executor = Executors.newSingleThreadExecutor()
  private val sessions = HashMap<Double, Long>()
  private var nextSessionId = 1.0

  override fun getName(): String = NativeMnnLlmSpec.NAME

  private external fun nativeIsAvailable(): Boolean
  private external fun nativeCreate(configPath: String, overrideConfigJson: String): Long
  private external fun nativeGenerate(
      ptr: Long,
      roles: Array<String>,
      contents: Array<String>,
      maxNewTokens: Int,
      requestId: String,
  ): String?
  private external fun nativeStop(ptr: Long)
  private external fun nativeReset(ptr: Long)
  private external fun nativeRelease(ptr: Long)
  private external fun nativeSetConfig(ptr: Long, configJson: String): Boolean
  private external fun nativeGetMetrics(ptr: Long): LongArray
  private external fun nativeApplyChatTemplate(
      ptr: Long,
      roles: Array<String>,
      contents: Array<String>,
  ): String?
  private external fun nativeTokenize(ptr: Long, text: String): IntArray?

  /** Called from JNI once per streamed chunk during nativeGenerate. */
  fun onNativeToken(requestId: String, token: String) {
    val payload = Arguments.createMap().apply {
      putString("requestId", requestId)
      putString("token", token)
    }
    try {
      reactApplicationContext
          .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
          .emit(EVENT_TOKEN, payload)
    } catch (t: Throwable) {
      // A token that arrives after the React context went away is dropped.
    }
  }

  override fun addListener(eventName: String) {
    // Required by NativeEventEmitter; no per-listener bookkeeping needed.
  }

  override fun removeListeners(count: Double) {
    // Required by NativeEventEmitter; no per-listener bookkeeping needed.
  }

  override fun isAvailable(promise: Promise) {
    promise.resolve(nativeIsAvailable())
  }

  override fun loadModel(configPath: String, overrideConfigJson: String, promise: Promise) {
    if (!nativeIsAvailable()) {
      promise.reject("E_MNN_UNSUPPORTED", "MNN engine is not available in this build")
      return
    }
    executor.execute {
      try {
        val ptr = nativeCreate(configPath, overrideConfigJson)
        if (ptr == 0L) {
          promise.reject(
              "E_MNN_LOAD",
              "MNN could not load the model at $configPath. Check that config.json and the model files it references exist.")
          return@execute
        }
        val id = synchronized(sessions) {
          val id = nextSessionId
          nextSessionId += 1
          sessions[id] = ptr
          id
        }
        promise.resolve(id)
      } catch (t: Throwable) {
        promise.reject("E_MNN_LOAD", t.message ?: "MNN model load failed", t)
      }
    }
  }

  override fun generate(
      sessionId: Double,
      messagesJson: String,
      configJson: String,
      maxNewTokens: Double,
      requestId: String,
      promise: Promise,
  ) {
    val ptr = synchronized(sessions) { sessions[sessionId] }
    if (ptr == null) {
      promise.reject("E_MNN_SESSION", "MNN session is not loaded")
      return
    }
    val messages = try {
      parseMessages(messagesJson)
    } catch (t: Throwable) {
      promise.reject("E_MNN_PARAMS", t.message ?: "Invalid messages", t)
      return
    }
    if (messages.first.isEmpty()) {
      promise.reject("E_MNN_PARAMS", "No messages to send")
      return
    }
    val maxNew = maxNewTokens.toInt().let { if (it > 0) it else 512 }
    executor.execute {
      try {
        if (configJson.isNotEmpty()) {
          nativeSetConfig(ptr, configJson)
        }
        val text = nativeGenerate(ptr, messages.first, messages.second, maxNew, requestId)
        if (text == null) {
          promise.reject("E_MNN_GENERATE", "MNN generation failed")
          return@execute
        }
        val metrics = nativeGetMetrics(ptr) ?: LongArray(6)
        val result = Arguments.createMap().apply {
          putString("text", text)
          putDouble("promptTokens", metrics.getOrElse(0) { 0L }.toDouble())
          putDouble("predictedTokens", metrics.getOrElse(1) { 0L }.toDouble())
          putDouble("prefillMs", metrics.getOrElse(2) { 0L } / 1000.0)
          putDouble("decodeMs", metrics.getOrElse(3) { 0L } / 1000.0)
          putDouble("status", metrics.getOrElse(4) { -1L }.toDouble())
          putBoolean("stopped", metrics.getOrElse(5) { 0L } != 0L)
        }
        promise.resolve(result)
      } catch (t: Throwable) {
        promise.reject("E_MNN_GENERATE", t.message ?: "MNN generation failed", t)
      }
    }
  }

  override fun stop(sessionId: Double, promise: Promise) {
    val ptr = synchronized(sessions) { sessions[sessionId] }
    if (ptr != null) {
      nativeStop(ptr)
      promise.resolve(true)
      return
    }
    promise.resolve(false)
  }

  override fun reset(sessionId: Double, promise: Promise) {
    val ptr = synchronized(sessions) { sessions[sessionId] }
    if (ptr == null) {
      promise.resolve(false)
      return
    }
    executor.execute {
      try {
        nativeReset(ptr)
        promise.resolve(true)
      } catch (t: Throwable) {
        promise.reject("E_MNN_RESET", t.message ?: "MNN reset failed", t)
      }
    }
  }

  override fun release(sessionId: Double, promise: Promise) {
    val ptr = synchronized(sessions) { sessions.remove(sessionId) }
    if (ptr == null) {
      promise.resolve(false)
      return
    }
    executor.execute {
      try {
        nativeRelease(ptr)
        promise.resolve(true)
      } catch (t: Throwable) {
        promise.reject("E_MNN_RELEASE", t.message ?: "MNN release failed", t)
      }
    }
  }

  override fun applyChatTemplate(sessionId: Double, messagesJson: String, promise: Promise) {
    val ptr = synchronized(sessions) { sessions[sessionId] }
    if (ptr == null) {
      promise.reject("E_MNN_SESSION", "MNN session is not loaded")
      return
    }
    val messages = try {
      parseMessages(messagesJson)
    } catch (t: Throwable) {
      promise.reject("E_MNN_PARAMS", t.message ?: "Invalid messages", t)
      return
    }
    executor.execute {
      try {
        val prompt = nativeApplyChatTemplate(ptr, messages.first, messages.second)
        promise.resolve(prompt ?: "")
      } catch (t: Throwable) {
        promise.reject("E_MNN_TEMPLATE", t.message ?: "Template failed", t)
      }
    }
  }

  override fun tokenize(sessionId: Double, text: String, promise: Promise) {
    val ptr = synchronized(sessions) { sessions[sessionId] }
    if (ptr == null) {
      promise.reject("E_MNN_SESSION", "MNN session is not loaded")
      return
    }
    executor.execute {
      try {
        val ids = nativeTokenize(ptr, text) ?: IntArray(0)
        val result = Arguments.createArray()
        ids.forEach { result.pushInt(it) }
        promise.resolve(result)
      } catch (t: Throwable) {
        promise.reject("E_MNN_TOKENIZE", t.message ?: "Tokenize failed", t)
      }
    }
  }

  override fun importDirectory(treeUri: String, destPath: String, promise: Promise) {
    executor.execute {
      try {
        val uri = Uri.parse(treeUri)
        val rootDocId = DocumentsContract.getTreeDocumentId(uri)
        val dest = File(destPath)
        copyTree(uri, rootDocId, dest)
        promise.resolve(dest.absolutePath)
      } catch (t: Throwable) {
        promise.reject("E_MNN_IMPORT", t.message ?: "Could not copy model folder", t)
      }
    }
  }

  /**
   * Recursively copies a document-picker tree into app storage. RNFS cannot
   * read `content://` directory trees, so the copy happens here.
   */
  private fun copyTree(treeUri: Uri, parentDocId: String, dest: File) {
    val resolver = reactApplicationContext.contentResolver
    if (!dest.exists() && !dest.mkdirs()) {
      throw IOException("Cannot create folder ${dest.absolutePath}")
    }
    val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId)
    val projection = arrayOf(
        DocumentsContract.Document.COLUMN_DOCUMENT_ID,
        DocumentsContract.Document.COLUMN_DISPLAY_NAME,
        DocumentsContract.Document.COLUMN_MIME_TYPE,
    )
    var seen = 0
    resolver.query(childrenUri, projection, null, null, null)?.use { cursor ->
      while (cursor.moveToNext()) {
        seen += 1
        val childId = cursor.getString(0) ?: continue
        val name = cursor.getString(1) ?: continue
        val mime = cursor.getString(2) ?: ""
        // Never let a provider-supplied name escape the destination folder.
        val safeName = name.replace("/", "_").replace("\\", "_")
        if (safeName.isEmpty() || safeName == "." || safeName == "..") {
          continue
        }
        val outFile = File(dest, safeName)
        if (mime == DocumentsContract.Document.MIME_TYPE_DIR) {
          copyTree(treeUri, childId, outFile)
        } else {
          val childUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, childId)
          val input = resolver.openInputStream(childUri)
              ?: throw IOException("Cannot open $safeName")
          input.use { source ->
            FileOutputStream(outFile).use { target -> source.copyTo(target) }
          }
        }
      }
    } ?: throw IOException("Cannot read the selected folder")
    if (seen == 0 && dest.listFiles()?.isEmpty() != false) {
      throw IOException("The selected folder is empty")
    }
  }

  /**
   * Converts OpenAI-style messages (role + string or text-part array content)
   * into the parallel role/content arrays the native bridge reads.
   */
  private fun parseMessages(messagesJson: String): Pair<Array<String>, Array<String>> {
    val array = JSONArray(messagesJson)
    val roles = ArrayList<String>(array.length())
    val contents = ArrayList<String>(array.length())
    for (i in 0 until array.length()) {
      val item = array.optJSONObject(i) ?: continue
      val role = item.optString("role", "user").ifEmpty { "user" }
      val content = flattenContent(item.opt("content"))
      roles.add(role)
      contents.add(content)
    }
    return Pair(roles.toTypedArray(), contents.toTypedArray())
  }

  private fun flattenContent(raw: Any?): String {
    return when (raw) {
      null, JSONObject.NULL -> ""
      is String -> raw
      is JSONArray -> {
        val sb = StringBuilder()
        for (i in 0 until raw.length()) {
          val part = raw.optJSONObject(i) ?: continue
          val type = part.optString("type", "")
          if (type == "text" || type == "input_text") {
            sb.append(part.optString("text", ""))
          }
        }
        sb.toString()
      }
      is JSONObject -> raw.optString("text", raw.toString())
      else -> raw.toString()
    }
  }

  companion object {
    const val EVENT_TOKEN = "MnnLlmToken"
  }
}
