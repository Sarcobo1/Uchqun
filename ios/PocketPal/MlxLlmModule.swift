import Foundation
import Metal
import React
import MLXLLM
import MLXLMCommon
import MLXHuggingFace
import Tokenizers

/// Native MLX Swift inference module for iOS.
///
/// Mirrors the Android MNN bridge (`MnnLlm`) so the JavaScript layer can load,
/// stream from and release local MLX model directories. Models are directories
/// holding `config.json`, `.safetensors` weight files and tokenizer files.
@objc(MlxLlm)
final class MlxLlmModule: RCTEventEmitter, @unchecked Sendable {
    private let lock = NSLock()
    private var nextSessionId = 1
    private var sessions: [Int: MlxSession] = [:]
    private var hasListeners = false

    private final class MlxSession: @unchecked Sendable {
        let container: ModelContainer
        private let stateLock = NSLock()
        private var nextGenerationToken = 1
        private var activeToken: Int?
        private var activeTask: Task<Void, Never>?
        private var stopRequested = false

        init(container: ModelContainer) {
            self.container = container
        }

        func startGeneration() -> Int? {
            stateLock.lock()
            defer { stateLock.unlock() }
            if activeToken != nil {
                return nil
            }
            stopRequested = false
            let token = nextGenerationToken
            nextGenerationToken += 1
            activeToken = token
            return token
        }

        func attachTask(_ task: Task<Void, Never>, token: Int) {
            stateLock.lock()
            let isCurrent = activeToken == token
            let shouldCancel = !isCurrent || stopRequested
            if isCurrent {
                activeTask = task
            }
            stateLock.unlock()
            if shouldCancel {
                task.cancel()
            }
        }

        func finishGeneration(_ token: Int) {
            stateLock.lock()
            if activeToken == token {
                activeTask = nil
                activeToken = nil
                stopRequested = false
            }
            stateLock.unlock()
        }

        func requestStop() {
            stateLock.lock()
            stopRequested = true
            let task = activeTask
            stateLock.unlock()
            task?.cancel()
        }

        var isStopRequested: Bool {
            stateLock.lock()
            defer { stateLock.unlock() }
            return stopRequested
        }
    }

    override class func requiresMainQueueSetup() -> Bool {
        false
    }

    override func supportedEvents() -> [String]! {
        ["MlxLlmToken"]
    }

    override func startObserving() {
        hasListeners = true
    }

    override func stopObserving() {
        hasListeners = false
    }

    private func registerSession(container: ModelContainer) -> Int {
        lock.lock()
        defer { lock.unlock() }
        let sessionId = nextSessionId
        nextSessionId += 1
        sessions[sessionId] = MlxSession(container: container)
        return sessionId
    }

    private func session(for sessionId: Int) -> MlxSession? {
        lock.lock()
        defer { lock.unlock() }
        return sessions[sessionId]
    }

    private func removeSession(_ sessionId: Int) -> MlxSession? {
        lock.lock()
        defer { lock.unlock() }
        return sessions.removeValue(forKey: sessionId)
    }

    private func emitToken(requestId: String, token: String) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.hasListeners else {
                return
            }
            self.sendEvent(
                withName: "MlxLlmToken",
                body: ["requestId": requestId, "token": token]
            )
        }
    }

    @objc(isAvailable:rejecter:)
    func isAvailable(
        _ resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        resolve(MTLCreateSystemDefaultDevice() != nil)
    }

    @objc(loadModel:overrideConfigJson:resolver:rejecter:)
    func loadModel(
        _ configPath: String,
        overrideConfigJson: String,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        _ = overrideConfigJson
        let fileManager = FileManager.default
        var isDirectory: ObjCBool = false
        guard fileManager.fileExists(atPath: configPath, isDirectory: &isDirectory) else {
            reject("mlx_model_missing", "Model file not found: \(configPath)", nil)
            return
        }
        let directoryURL = isDirectory.boolValue
            ? URL(fileURLWithPath: configPath)
            : URL(fileURLWithPath: configPath).deletingLastPathComponent()
        guard fileManager.fileExists(
            atPath: directoryURL.appendingPathComponent("config.json").path
        ) else {
            reject("mlx_model_invalid", "No config.json in \(directoryURL.path)", nil)
            return
        }

        Task { [weak self] in
            guard let self = self else {
                return
            }
            do {
                let container = try await LLMModelFactory.shared.loadContainer(
                    from: directoryURL,
                    using: #huggingFaceTokenizerLoader()
                )
                let sessionId = self.registerSession(container: container)
                resolve(sessionId)
            } catch {
                reject("mlx_load_failed", error.localizedDescription, error)
            }
        }
    }

    @objc(generate:messagesJson:configJson:maxNewTokens:requestId:resolver:rejecter:)
    func generate(
        _ sessionId: Double,
        messagesJson: String,
        configJson: String,
        maxNewTokens: Double,
        requestId: String,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let session = session(for: Int(sessionId)) else {
            reject("mlx_no_session", "MLX model is not loaded", nil)
            return
        }
        let rawMessages = Self.parseRawMessages(messagesJson)
        let chatMessages = Self.chatMessages(from: rawMessages)
        guard !chatMessages.isEmpty else {
            reject("mlx_empty_prompt", "Nothing to send to the MLX model", nil)
            return
        }
        guard let token = session.startGeneration() else {
            reject("mlx_busy", "MLX is already generating for this model", nil)
            return
        }
        let parameters = Self.generateParameters(
            configJson: configJson,
            maxNewTokens: maxNewTokens
        )
        let maxTokens = parameters.maxTokens ?? 0
        let container = session.container

        let task = Task { [weak self] in
            let started = Date()
            var text = ""
            var firstTokenAt: Date?
            var stopped = false
            var promptTokens = 0

            do {
                let tokenizer = await container.tokenizer
                if let promptIds = try? tokenizer.applyChatTemplate(messages: rawMessages) {
                    promptTokens = promptIds.count
                }
            }

            do {
                let chat = ChatSession(container, generateParameters: parameters)
                let stream = chat.streamResponse(to: chatMessages)
                for try await chunk in stream {
                    if Task.isCancelled || session.isStopRequested {
                        stopped = true
                        break
                    }
                    if chunk.isEmpty {
                        continue
                    }
                    if firstTokenAt == nil {
                        firstTokenAt = Date()
                    }
                    text += chunk
                    self?.emitToken(requestId: requestId, token: chunk)
                }
                if Task.isCancelled || session.isStopRequested {
                    stopped = true
                }
                await chat.synchronize()
            } catch is CancellationError {
                stopped = true
            } catch {
                if Task.isCancelled || session.isStopRequested {
                    stopped = true
                } else {
                    session.finishGeneration(token)
                    reject("mlx_generate_failed", error.localizedDescription, error)
                    return
                }
            }

            let tokenizer = await container.tokenizer
            let predictedTokens = tokenizer.encode(text: text, addSpecialTokens: false).count
            let finishedAt = Date()
            let totalMs = max(0, finishedAt.timeIntervalSince(started) * 1000)
            let prefillMs = firstTokenAt.map {
                max(0, $0.timeIntervalSince(started) * 1000)
            } ?? totalMs
            let decodeMs = max(0, totalMs - prefillMs)
            let hitLimit = !stopped && maxTokens > 0 && predictedTokens >= maxTokens
            let status = stopped ? 3 : (hitLimit ? 2 : 1)

            session.finishGeneration(token)
            resolve([
                "text": text,
                "promptTokens": promptTokens,
                "predictedTokens": predictedTokens,
                "prefillMs": prefillMs,
                "decodeMs": decodeMs,
                "status": status,
                "stopped": stopped,
            ])
        }
        session.attachTask(task, token: token)
    }

    @objc(stop:resolver:rejecter:)
    func stop(
        _ sessionId: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let session = session(for: Int(sessionId)) else {
            resolve(false)
            return
        }
        session.requestStop()
        resolve(true)
    }

    @objc(reset:resolver:rejecter:)
    func reset(
        _ sessionId: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        resolve(session(for: Int(sessionId)) != nil)
    }

    @objc(release:resolver:rejecter:)
    func release(
        _ sessionId: Double,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        let removed = removeSession(Int(sessionId))
        removed?.requestStop()
        resolve(removed != nil)
    }

    @objc(applyChatTemplate:messagesJson:resolver:rejecter:)
    func applyChatTemplate(
        _ sessionId: Double,
        messagesJson: String,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let session = session(for: Int(sessionId)) else {
            reject("mlx_no_session", "MLX model is not loaded", nil)
            return
        }
        let rawMessages = Self.parseRawMessages(messagesJson)
        guard !rawMessages.isEmpty else {
            reject("mlx_empty_prompt", "No messages for the chat template", nil)
            return
        }
        Task {
            do {
                let tokenizer = await session.container.tokenizer
                let tokenIds = try tokenizer.applyChatTemplate(messages: rawMessages)
                resolve(tokenizer.decode(tokenIds: tokenIds))
            } catch {
                reject("mlx_template_failed", error.localizedDescription, error)
            }
        }
    }

    @objc(tokenize:text:resolver:rejecter:)
    func tokenize(
        _ sessionId: Double,
        text: String,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let session = session(for: Int(sessionId)) else {
            reject("mlx_no_session", "MLX model is not loaded", nil)
            return
        }
        Task {
            let tokens = await session.container.encode(text)
            resolve(tokens)
        }
    }

    @objc(importDirectory:destPath:resolver:rejecter:)
    func importDirectory(
        _ treeUri: String,
        destPath: String,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        let fileManager = FileManager.default
        let sourceURL: URL
        if let url = URL(string: treeUri), url.isFileURL {
            sourceURL = url
        } else {
            sourceURL = URL(fileURLWithPath: treeUri)
        }
        let scoped = sourceURL.startAccessingSecurityScopedResource()
        defer {
            if scoped {
                sourceURL.stopAccessingSecurityScopedResource()
            }
        }
        do {
            var isDirectory: ObjCBool = false
            guard fileManager.fileExists(atPath: sourceURL.path, isDirectory: &isDirectory),
                isDirectory.boolValue
            else {
                reject("mlx_import_failed", "Selected item is not a folder", nil)
                return
            }
            let destinationURL = URL(fileURLWithPath: destPath)
            if fileManager.fileExists(atPath: destinationURL.path) {
                try fileManager.removeItem(at: destinationURL)
            }
            try fileManager.createDirectory(
                at: destinationURL,
                withIntermediateDirectories: true
            )
            let children = try fileManager.contentsOfDirectory(
                at: sourceURL,
                includingPropertiesForKeys: nil
            )
            for child in children {
                try fileManager.copyItem(
                    at: child,
                    to: destinationURL.appendingPathComponent(child.lastPathComponent)
                )
            }
            resolve(destPath)
        } catch {
            reject("mlx_import_failed", error.localizedDescription, error)
        }
    }

    private static func flattenContent(_ raw: Any?) -> String {
        if let text = raw as? String {
            return text
        }
        if let parts = raw as? [Any] {
            return parts.map { part -> String in
                if let text = part as? String {
                    return text
                }
                if let dict = part as? [String: Any],
                    (dict["type"] as? String) == "text",
                    let text = dict["text"] as? String
                {
                    return text
                }
                return ""
            }.joined()
        }
        if raw == nil || raw is NSNull {
            return ""
        }
        return String(describing: raw!)
    }

    private static func parseRawMessages(_ json: String) -> [[String: any Sendable]] {
        guard let data = json.data(using: .utf8),
            let array = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]]
        else {
            return []
        }
        var out: [[String: any Sendable]] = []
        for item in array {
            let role = (item["role"] as? String)?.lowercased() ?? "user"
            let content = flattenContent(item["content"])
            out.append(["role": role, "content": content])
        }
        return out
    }

    private static func chatMessages(
        from raw: [[String: any Sendable]]
    ) -> [Chat.Message] {
        raw.map { item in
            let roleString = (item["role"] as? String)?.lowercased() ?? "user"
            let content = item["content"] as? String ?? ""
            let role: Chat.Message.Role
            switch roleString {
            case "system":
                role = .system
            case "assistant":
                role = .assistant
            case "tool":
                role = .tool
            default:
                role = .user
            }
            return Chat.Message(role: role, content: content)
        }
    }

    private static func number(_ config: [String: Any], _ key: String) -> Float? {
        if let value = config[key] as? NSNumber {
            return Float(truncating: value)
        }
        if let value = config[key] as? Double {
            return Float(value)
        }
        if let value = config[key] as? Int {
            return Float(value)
        }
        return nil
    }

    private static func generateParameters(
        configJson: String,
        maxNewTokens: Double
    ) -> GenerateParameters {
        let config: [String: Any]
        if let data = configJson.data(using: .utf8),
            let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        {
            config = parsed
        } else {
            config = [:]
        }
        let temperature = max(0, number(config, "temperature") ?? 0.7)
        let topP = min(1, max(0.01, number(config, "top_p") ?? 0.95))
        let topK = max(0, Int(number(config, "top_k") ?? 40))
        let minP = min(1, max(0, number(config, "min_p") ?? 0))
        let repetitionPenalty = number(config, "repetition_penalty")
        let requested = maxNewTokens.isFinite ? Int(maxNewTokens) : 1024
        let maxTokens = min(max(1, requested), 16384)
        return GenerateParameters(
            maxTokens: maxTokens,
            temperature: temperature,
            topP: topP,
            topK: topK,
            minP: minP,
            repetitionPenalty: repetitionPenalty
        )
    }
}
