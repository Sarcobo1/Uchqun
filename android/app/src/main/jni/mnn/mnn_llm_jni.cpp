// JNI bridge between MnnLlmModule (Kotlin) and MNN-LLM (libllm.so / libMNN.so).
//
// MNN-LLM is Alibaba's on-device LLM inference engine built on MNN. The native
// libraries shipped in jniLibs/arm64-v8a are the official MNN 3.6.2 release
// build (cpu + opencl + vulkan). Other ABIs compile this file without
// POCKETPAL_HAS_MNN and report the engine as unavailable instead of shipping a
// stub that pretends to work.
//
// Generation is stepped one token at a time (prefill with max_new_tokens=0,
// then generate(1) in a loop). That is the pattern MNN's own Android app uses:
// it keeps streaming alive and lets the user stop between tokens. A custom
// streambuf turns the bytes MNN writes into per-token callbacks on the
// module, and tracks the "<eop>" end marker MNN emits on the stop token.

#include <jni.h>
#include <android/log.h>

#include <atomic>
#include <cstdint>
#include <cstring>
#include <mutex>
#include <ostream>
#include <streambuf>
#include <string>
#include <vector>

#if defined(POCKETPAL_HAS_MNN) && POCKETPAL_HAS_MNN
#include <llm/llm.hpp>
#endif

#undef LOG_TAG
#define LOG_TAG "MnnLlm"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

namespace {

// Java Strings are UTF-16; JNI's GetStringUTFChars returns modified UTF-8,
// which MNN's tokenizer does not accept for 4-byte characters (emoji). Convert
// properly in both directions.
[[maybe_unused]] std::string jstringToUtf8(JNIEnv* env, jstring jstr) {
    if (jstr == nullptr) {
        return {};
    }
    const jsize len = env->GetStringLength(jstr);
    const jchar* chars = env->GetStringChars(jstr, nullptr);
    if (chars == nullptr) {
        return {};
    }
    std::string out;
    out.reserve(static_cast<size_t>(len));
    for (jsize i = 0; i < len; ++i) {
        uint32_t cp = chars[i];
        if (cp >= 0xD800 && cp <= 0xDBFF && i + 1 < len) {
            const uint32_t lo = chars[i + 1];
            if (lo >= 0xDC00 && lo <= 0xDFFF) {
                cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00);
                ++i;
            }
        }
        if (cp < 0x80) {
            out.push_back(static_cast<char>(cp));
        } else if (cp < 0x800) {
            out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else if (cp < 0x10000) {
            out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        } else {
            out.push_back(static_cast<char>(0xF0 | (cp >> 18)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
            out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
        }
    }
    env->ReleaseStringChars(jstr, chars);
    return out;
}

[[maybe_unused]] jstring utf8ToJstring(JNIEnv* env, const std::string& utf8) {
    std::u16string out;
    out.reserve(utf8.size());
    size_t i = 0;
    const size_t n = utf8.size();
    while (i < n) {
        const unsigned char c = static_cast<unsigned char>(utf8[i]);
        uint32_t cp = 0xFFFD;
        size_t len = 1;
        if (c < 0x80) {
            cp = c;
            len = 1;
        } else if ((c & 0xE0) == 0xC0 && i + 1 < n) {
            cp = ((c & 0x1F) << 6) | (static_cast<unsigned char>(utf8[i + 1]) & 0x3F);
            len = 2;
        } else if ((c & 0xF0) == 0xE0 && i + 2 < n) {
            cp = ((c & 0x0F) << 12) |
                 ((static_cast<unsigned char>(utf8[i + 1]) & 0x3F) << 6) |
                 (static_cast<unsigned char>(utf8[i + 2]) & 0x3F);
            len = 3;
        } else if ((c & 0xF8) == 0xF0 && i + 3 < n) {
            cp = ((c & 0x07) << 18) |
                 ((static_cast<unsigned char>(utf8[i + 1]) & 0x3F) << 12) |
                 ((static_cast<unsigned char>(utf8[i + 2]) & 0x3F) << 6) |
                 (static_cast<unsigned char>(utf8[i + 3]) & 0x3F);
            len = 4;
        }
        i += len;
        if (cp <= 0xFFFF) {
            out.push_back(static_cast<char16_t>(cp));
        } else {
            cp -= 0x10000;
            out.push_back(static_cast<char16_t>(0xD800 + (cp >> 10)));
            out.push_back(static_cast<char16_t>(0xDC00 + (cp & 0x3FF)));
        }
    }
    return env->NewString(reinterpret_cast<const jchar*>(out.data()),
                          static_cast<jsize>(out.size()));
}

// Length of the longest prefix that ends on a complete UTF-8 codepoint.
size_t completeUtf8PrefixLen(const std::string& s) {
    size_t i = 0;
    const size_t n = s.size();
    while (i < n) {
        const unsigned char c = static_cast<unsigned char>(s[i]);
        size_t len = 1;
        if ((c & 0x80) == 0) {
            len = 1;
        } else if ((c & 0xE0) == 0xC0) {
            len = 2;
        } else if ((c & 0xF0) == 0xE0) {
            len = 3;
        } else if ((c & 0xF8) == 0xF0) {
            len = 4;
        } else {
            i += 1;
            continue;
        }
        if (i + len > n) {
            break;
        }
        i += len;
    }
    return i;
}

// Control-char framed stop marker: MNN writes `end_with` to the stream only
// when the stop token is sampled, so the bridge scans for this exact sequence
// and never has to guess from tokenizer text that could occur in prose.
constexpr const char* kEndMarker = "\x1eMNN_EOP\x1e";

struct GenerateState {
    JNIEnv* env = nullptr;
    jobject module = nullptr;
    jmethodID onToken = nullptr;
    jstring requestId = nullptr;
    std::string pending;
    std::string text;
    bool finished = false;

    void emit(const std::string& bytes) {
        if (bytes.empty()) {
            return;
        }
        text += bytes;
        if (env != nullptr && module != nullptr && onToken != nullptr &&
            requestId != nullptr) {
            jstring jToken = utf8ToJstring(env, bytes);
            if (jToken != nullptr) {
                env->CallVoidMethod(module, onToken, requestId, jToken);
                env->DeleteLocalRef(jToken);
                if (env->ExceptionCheck()) {
                    env->ExceptionClear();
                }
            }
        }
    }

    void emitComplete(const std::string& part, bool final) {
        const size_t complete = final ? part.size() : completeUtf8PrefixLen(part);
        if (complete > 0) {
            emit(part.substr(0, complete));
        }
        pending = part.substr(complete);
    }

    void append(const char* data, size_t len) {
        if (finished || len == 0) {
            return;
        }
        pending.append(data, len);

        const std::string marker(kEndMarker);
        const size_t pos = pending.find(marker);
        if (pos != std::string::npos) {
            const std::string before = pending.substr(0, pos);
            pending = before;
            emitComplete(pending, true);
            if (!pending.empty()) {
                // Trailing invalid bytes before the marker: drop them.
                pending.clear();
            }
            finished = true;
            return;
        }

        // Hold back a suffix that could still become "<eop>" on the next write.
        size_t keep = 0;
        const size_t maxPrefix = marker.size() - 1;
        for (size_t k = 1; k <= maxPrefix && k <= pending.size(); ++k) {
            if (pending.compare(pending.size() - k, k, marker, 0, k) == 0) {
                keep = k;
            }
        }
        const size_t safeEnd = pending.size() - keep;
        const std::string head = pending.substr(0, safeEnd);
        const size_t complete = completeUtf8PrefixLen(head);
        if (complete > 0) {
            emit(head.substr(0, complete));
        }
        pending = pending.substr(complete);
    }

    void flushFinal() {
        if (finished) {
            pending.clear();
            return;
        }
        const size_t complete = completeUtf8PrefixLen(pending);
        if (complete > 0) {
            emit(pending.substr(0, complete));
        }
        pending.clear();
    }
};

class CallbackStreamBuf : public std::streambuf {
public:
    explicit CallbackStreamBuf(GenerateState* state) : state_(state) {}

protected:
    std::streamsize xsputn(const char* s, std::streamsize n) override {
        state_->append(s, static_cast<size_t>(n));
        return n;
    }
    int_type overflow(int_type ch) override {
        if (ch == traits_type::eof()) {
            return traits_type::not_eof(ch);
        }
        const char c = static_cast<char>(ch);
        state_->append(&c, 1);
        return ch;
    }
    int sync() override { return 0; }

private:
    GenerateState* state_;
};

#if defined(POCKETPAL_HAS_MNN) && POCKETPAL_HAS_MNN

using MNN::Transformer::ChatMessages;
using MNN::Transformer::Llm;
using MNN::Transformer::LlmContext;
using MNN::Transformer::LlmStatus;

struct Session {
    std::mutex mutex;
    std::atomic<bool> stopRequested{false};
    Llm* llm = nullptr;
    int64_t promptTokens = 0;
    int64_t predictedTokens = 0;
    int64_t prefillUs = 0;
    int64_t decodeUs = 0;
    int64_t status = -1;
    int64_t stoppedByUser = 0;
};

ChatMessages readMessages(JNIEnv* env, jobjectArray roles, jobjectArray contents) {
    ChatMessages messages;
    if (roles == nullptr || contents == nullptr) {
        return messages;
    }
    const jsize count = env->GetArrayLength(roles);
    const jsize contentCount = env->GetArrayLength(contents);
    const jsize n = count < contentCount ? count : contentCount;
    messages.reserve(static_cast<size_t>(n));
    for (jsize i = 0; i < n; ++i) {
        jstring jRole = static_cast<jstring>(env->GetObjectArrayElement(roles, i));
        jstring jContent =
            static_cast<jstring>(env->GetObjectArrayElement(contents, i));
        std::string role = jstringToUtf8(env, jRole);
        std::string content = jstringToUtf8(env, jContent);
        messages.emplace_back(std::move(role), std::move(content));
        if (jRole != nullptr) {
            env->DeleteLocalRef(jRole);
        }
        if (jContent != nullptr) {
            env->DeleteLocalRef(jContent);
        }
    }
    return messages;
}

#endif  // POCKETPAL_HAS_MNN

}  // namespace

extern "C" {

JNIEXPORT jboolean JNICALL
Java_com_pocketpal_MnnLlmModule_nativeIsAvailable(JNIEnv*, jobject) {
#if defined(POCKETPAL_HAS_MNN) && POCKETPAL_HAS_MNN
    return JNI_TRUE;
#else
    return JNI_FALSE;
#endif
}

JNIEXPORT jlong JNICALL Java_com_pocketpal_MnnLlmModule_nativeCreate(
    JNIEnv* env, jobject, jstring configPath, jstring overrideConfigJson) {
#if defined(POCKETPAL_HAS_MNN) && POCKETPAL_HAS_MNN
    const std::string path = jstringToUtf8(env, configPath);
    if (path.empty()) {
        return 0;
    }
    Llm* llm = Llm::createLLM(path);
    if (llm == nullptr) {
        LOGE("createLLM failed for %s", path.c_str());
        return 0;
    }
    const std::string overrideJson = jstringToUtf8(env, overrideConfigJson);
    if (!overrideJson.empty()) {
        llm->set_config(overrideJson);
    }
    if (!llm->load()) {
        LOGE("MNN load() failed for %s", path.c_str());
        Llm::destroy(llm);
        return 0;
    }
    auto* session = new Session();
    session->llm = llm;
    LOGI("MNN model loaded: %s", path.c_str());
    return reinterpret_cast<jlong>(session);
#else
    (void)env;
    (void)configPath;
    (void)overrideConfigJson;
    return 0;
#endif
}

JNIEXPORT jstring JNICALL Java_com_pocketpal_MnnLlmModule_nativeGenerate(
    JNIEnv* env, jobject thiz, jlong ptr, jobjectArray roles,
    jobjectArray contents, jint maxNewTokens, jstring requestId) {
#if defined(POCKETPAL_HAS_MNN) && POCKETPAL_HAS_MNN
    auto* session = reinterpret_cast<Session*>(ptr);
    if (session == nullptr || session->llm == nullptr) {
        return nullptr;
    }
    std::lock_guard<std::mutex> lock(session->mutex);
    session->stopRequested.store(false);
    session->stoppedByUser = 0;

    ChatMessages messages = readMessages(env, roles, contents);
    if (messages.empty()) {
        return nullptr;
    }

    jclass cls = env->GetObjectClass(thiz);
    jmethodID onToken = env->GetMethodID(
        cls, "onNativeToken", "(Ljava/lang/String;Ljava/lang/String;)V");
    if (onToken == nullptr) {
        env->ExceptionClear();
        env->DeleteLocalRef(cls);
        return nullptr;
    }

    GenerateState state;
    state.env = env;
    state.module = thiz;
    state.onToken = onToken;
    state.requestId = requestId;
    CallbackStreamBuf streamBuf(&state);
    std::ostream os(&streamBuf);

    session->llm->reset();

    // Prefill only. Decode is stepped below so the UI streams every token and
    // Stop lands between tokens.
    session->llm->response(messages, &os, kEndMarker, 0);

    const int maxNew = maxNewTokens > 0 ? maxNewTokens : 512;
    // Decode in small chunks instead of one token at a time. MNN's generate(n)
    // runs the decode loop inside the engine, which is much faster than
    // crossing back into Java/Kotlin for every single token, while the chunk
    // size keeps Stop responsive within a few tokens.
    const int chunkSize = 8;
    int generated = 0;
    auto* ctx = const_cast<LlmContext*>(session->llm->getContext());
    while (!state.finished && !session->stopRequested.load() &&
           generated < maxNew) {
        if (ctx != nullptr) {
            if (ctx->status == LlmStatus::INTERNAL_ERROR ||
                ctx->status == LlmStatus::TIMEOUT ||
                ctx->status == LlmStatus::USER_CANCEL) {
                break;
            }
            // Prefill-only response() and single-token generate() leave the
            // context in a finished state. The prebuilt runtime needs it reset
            // to RUNNING before the next decode step.
            if (ctx->status == LlmStatus::MAX_TOKENS_FINISHED ||
                ctx->status == LlmStatus::NORMAL_FINISHED) {
                ctx->status = LlmStatus::RUNNING;
            }
        }
        const int remaining = maxNew - generated;
        const int step = remaining < chunkSize ? remaining : chunkSize;
        session->llm->generate(step);
        generated += step;
        if (session->stopRequested.load()) {
            break;
        }
        if (ctx != nullptr && ctx->status == LlmStatus::NORMAL_FINISHED) {
            break;
        }
    }

    state.flushFinal();
    session->stoppedByUser = session->stopRequested.load() ? 1 : 0;

    ctx = const_cast<LlmContext*>(session->llm->getContext());
    if (ctx != nullptr) {
        session->promptTokens = ctx->prompt_len;
        session->predictedTokens =
            static_cast<int64_t>(ctx->output_tokens.size());
        session->prefillUs = ctx->prefill_us;
        session->decodeUs = ctx->decode_us;
        session->status = static_cast<int64_t>(ctx->status);
    }

    env->DeleteLocalRef(cls);
    return utf8ToJstring(env, state.text);
#else
    (void)env;
    (void)thiz;
    (void)ptr;
    (void)roles;
    (void)contents;
    (void)maxNewTokens;
    (void)requestId;
    return nullptr;
#endif
}

JNIEXPORT void JNICALL
Java_com_pocketpal_MnnLlmModule_nativeStop(JNIEnv*, jobject, jlong ptr) {
#if defined(POCKETPAL_HAS_MNN) && POCKETPAL_HAS_MNN
    auto* session = reinterpret_cast<Session*>(ptr);
    if (session != nullptr) {
        session->stopRequested.store(true);
    }
#else
    (void)ptr;
#endif
}

JNIEXPORT void JNICALL
Java_com_pocketpal_MnnLlmModule_nativeReset(JNIEnv*, jobject, jlong ptr) {
#if defined(POCKETPAL_HAS_MNN) && POCKETPAL_HAS_MNN
    auto* session = reinterpret_cast<Session*>(ptr);
    if (session == nullptr || session->llm == nullptr) {
        return;
    }
    std::lock_guard<std::mutex> lock(session->mutex);
    session->llm->reset();
#else
    (void)ptr;
#endif
}

JNIEXPORT void JNICALL
Java_com_pocketpal_MnnLlmModule_nativeRelease(JNIEnv*, jobject, jlong ptr) {
#if defined(POCKETPAL_HAS_MNN) && POCKETPAL_HAS_MNN
    auto* session = reinterpret_cast<Session*>(ptr);
    if (session == nullptr) {
        return;
    }
    {
        std::lock_guard<std::mutex> lock(session->mutex);
        if (session->llm != nullptr) {
            Llm::destroy(session->llm);
            session->llm = nullptr;
        }
    }
    delete session;
#else
    (void)ptr;
#endif
}

JNIEXPORT jboolean JNICALL Java_com_pocketpal_MnnLlmModule_nativeSetConfig(
    JNIEnv* env, jobject, jlong ptr, jstring configJson) {
#if defined(POCKETPAL_HAS_MNN) && POCKETPAL_HAS_MNN
    auto* session = reinterpret_cast<Session*>(ptr);
    if (session == nullptr || session->llm == nullptr) {
        return JNI_FALSE;
    }
    const std::string json = jstringToUtf8(env, configJson);
    if (json.empty()) {
        return JNI_TRUE;
    }
    std::lock_guard<std::mutex> lock(session->mutex);
    return session->llm->set_config(json) ? JNI_TRUE : JNI_FALSE;
#else
    (void)env;
    (void)ptr;
    (void)configJson;
    return JNI_FALSE;
#endif
}

JNIEXPORT jlongArray JNICALL Java_com_pocketpal_MnnLlmModule_nativeGetMetrics(
    JNIEnv* env, jobject, jlong ptr) {
    jlong values[6] = {0, 0, 0, 0, -1, 0};
#if defined(POCKETPAL_HAS_MNN) && POCKETPAL_HAS_MNN
    auto* session = reinterpret_cast<Session*>(ptr);
    if (session != nullptr) {
        values[0] = session->promptTokens;
        values[1] = session->predictedTokens;
        values[2] = session->prefillUs;
        values[3] = session->decodeUs;
        values[4] = session->status;
        values[5] = session->stoppedByUser;
    }
#else
    (void)ptr;
#endif
    jlongArray result = env->NewLongArray(6);
    if (result != nullptr) {
        env->SetLongArrayRegion(result, 0, 6, values);
    }
    return result;
}

JNIEXPORT jstring JNICALL
Java_com_pocketpal_MnnLlmModule_nativeApplyChatTemplate(
    JNIEnv* env, jobject, jlong ptr, jobjectArray roles, jobjectArray contents) {
#if defined(POCKETPAL_HAS_MNN) && POCKETPAL_HAS_MNN
    auto* session = reinterpret_cast<Session*>(ptr);
    if (session == nullptr || session->llm == nullptr) {
        return nullptr;
    }
    std::lock_guard<std::mutex> lock(session->mutex);
    const ChatMessages messages = readMessages(env, roles, contents);
    if (messages.empty()) {
        return utf8ToJstring(env, "");
    }
    std::string prompt = session->llm->apply_chat_template(messages);
    if (prompt.empty()) {
        // Model carries no chat template: keep a readable transcript so stop
        // token / thinking detection still has text to inspect.
        std::string fallback;
        for (const auto& message : messages) {
            fallback += message.first + ": " + message.second + "\n";
        }
        prompt = fallback;
    }
    return utf8ToJstring(env, prompt);
#else
    (void)env;
    (void)ptr;
    (void)roles;
    (void)contents;
    return nullptr;
#endif
}

JNIEXPORT jintArray JNICALL Java_com_pocketpal_MnnLlmModule_nativeTokenize(
    JNIEnv* env, jobject, jlong ptr, jstring text) {
#if defined(POCKETPAL_HAS_MNN) && POCKETPAL_HAS_MNN
    auto* session = reinterpret_cast<Session*>(ptr);
    if (session == nullptr || session->llm == nullptr) {
        return nullptr;
    }
    const std::string utf8 = jstringToUtf8(env, text);
    std::vector<int> ids;
    {
        std::lock_guard<std::mutex> lock(session->mutex);
        ids = session->llm->tokenizer_encode(utf8);
    }
    jintArray result = env->NewIntArray(static_cast<jsize>(ids.size()));
    if (result != nullptr && !ids.empty()) {
        env->SetIntArrayRegion(result, 0, static_cast<jsize>(ids.size()),
                               reinterpret_cast<const jint*>(ids.data()));
    }
    return result;
#else
    (void)env;
    (void)ptr;
    (void)text;
    return nullptr;
#endif
}

}  // extern "C"
