import Darwin
import Foundation
import Network
import MLXLLM
import MLXLMCommon
import MLXHuggingFace
import Tokenizers

// MARK: - Arguments

struct ServerOptions {
    let modelPath: String
    let host: String
    let port: UInt16
}

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("mlx-server: \(message)\n".utf8))
    exit(1)
}

func parseOptions() -> ServerOptions {
    let args = Array(CommandLine.arguments.dropFirst())
    var modelPath: String?
    var host = "127.0.0.1"
    var port: Int?
    var index = 0
    while index < args.count {
        let arg = args[index]
        switch arg {
        case "--version":
            print("mlx-server 1.0.0 (MLX Swift)")
            exit(0)
        case "--help", "-h":
            print("Usage: mlx-server --model <dir> [--host 127.0.0.1] [--port <port>]")
            exit(0)
        case "--model":
            index += 1
            guard index < args.count else { fail("missing value for --model") }
            modelPath = args[index]
        case "--host":
            index += 1
            guard index < args.count else { fail("missing value for --host") }
            host = args[index]
        case "--port":
            index += 1
            guard index < args.count, let value = Int(args[index]) else {
                fail("invalid value for --port")
            }
            port = value
        default:
            fail("unknown argument: \(arg)")
        }
        index += 1
    }
    guard let modelPath else { fail("--model is required") }
    guard let port, port > 0, port <= 65535 else {
        fail("--port is required and must be between 1 and 65535")
    }
    return ServerOptions(modelPath: modelPath, host: host, port: UInt16(port))
}

// MARK: - HTTP

struct HTTPRequest {
    let method: String
    let path: String
    let body: Data
}

final class HTTPConnection: @unchecked Sendable {
    private let connection: NWConnection
    private let queue = DispatchQueue(label: "uchqun.mlx.http.connection")
    private var buffer = Data()
    private var handler: ((HTTPRequest, HTTPConnection) -> Void)?
    private var closed = false
    private var keepAlive: HTTPConnection?

    init(connection: NWConnection) {
        self.connection = connection
    }

    func start(handler: @escaping (HTTPRequest, HTTPConnection) -> Void) {
        self.handler = handler
        self.keepAlive = self
        connection.stateUpdateHandler = { [weak self] state in
            switch state {
            case .failed, .cancelled:
                self?.markClosed()
            default:
                break
            }
        }
        connection.start(queue: queue)
        receive()
    }

    private func markClosed() {
        closed = true
        keepAlive = nil
    }

    private func receive() {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) {
            [weak self] data, _, isComplete, error in
            guard let self else { return }
            if let data, !data.isEmpty {
                self.buffer.append(data)
            }
            if error != nil {
                self.close()
                return
            }
            if let request = self.parseRequest() {
                let handler = self.handler
                self.handler = nil
                handler?(request, self)
                return
            }
            if self.buffer.count > 8 * 1024 * 1024 {
                self.sendJSON(
                    status: 413,
                    statusText: "Payload Too Large",
                    object: ["error": ["message": "Request is too large"]]
                )
                return
            }
            if isComplete {
                self.close()
                return
            }
            self.receive()
        }
    }

    private func parseRequest() -> HTTPRequest? {
        guard let headerRange = buffer.range(of: Data("\r\n\r\n".utf8)) else {
            return nil
        }
        let headerData = buffer.subdata(in: 0..<headerRange.lowerBound)
        guard let headerText = String(data: headerData, encoding: .utf8) else {
            return nil
        }
        let lines = headerText.components(separatedBy: "\r\n")
        guard let requestLine = lines.first else { return nil }
        let parts = requestLine.split(separator: " ", maxSplits: 2).map(String.init)
        guard parts.count >= 2 else { return nil }
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            if let colon = line.firstIndex(of: ":") {
                let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
                let value = line[line.index(after: colon)...]
                    .trimmingCharacters(in: .whitespaces)
                headers[name] = value
            }
        }
        let contentLength = Int(headers["content-length"] ?? "0") ?? 0
        let bodyStart = headerRange.upperBound
        guard contentLength >= 0, buffer.count >= bodyStart + contentLength else {
            return nil
        }
        let body = buffer.subdata(in: bodyStart..<(bodyStart + contentLength))
        let rawPath = parts[1]
        let path = rawPath.split(separator: "?", maxSplits: 1).first.map(String.init) ?? rawPath
        return HTTPRequest(method: parts[0].uppercased(), path: path, body: body)
    }

    func sendJSON(status: Int, statusText: String, object: [String: Any]) {
        let body = (try? JSONSerialization.data(withJSONObject: object)) ?? Data("{}".utf8)
        var header = "HTTP/1.1 \(status) \(statusText)\r\n"
        header += "Content-Type: application/json\r\n"
        header += "Content-Length: \(body.count)\r\n"
        header += "Connection: close\r\n\r\n"
        send(Data(header.utf8) + body) { [weak self] _ in
            self?.close()
        }
    }

    func startEventStream() {
        let header = "HTTP/1.1 200 OK\r\n"
            + "Content-Type: text/event-stream\r\n"
            + "Cache-Control: no-cache\r\n"
            + "Connection: close\r\n\r\n"
        send(Data(header.utf8)) { _ in }
    }

    func sendEvent(_ data: Data, onError: @escaping () -> Void) {
        send(data) { error in
            if error != nil {
                onError()
            }
        }
    }

    func finishEventStream(after data: Data) {
        send(data) { [weak self] _ in
            self?.close()
        }
    }

    private func send(_ data: Data, completion: @escaping (NWError?) -> Void) {
        connection.send(content: data, completion: .contentProcessed { error in
            completion(error)
        })
    }

    func close() {
        guard !closed else { return }
        closed = true
        keepAlive = nil
        connection.cancel()
    }
}

// MARK: - Request models

struct ChatCompletionRequest: Decodable {
    let messages: [ChatMessageInput]
    let temperature: Float?
    let topP: Float?
    let topK: Int?
    let maxTokens: Int?

    enum CodingKeys: String, CodingKey {
        case messages
        case temperature
        case topP = "top_p"
        case topK = "top_k"
        case maxTokens = "max_tokens"
    }

    func chatMessages() -> [Chat.Message] {
        messages.map { item in
            let roleString = item.role.lowercased()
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
            return Chat.Message(role: role, content: item.content)
        }
    }

    func generateParameters() -> GenerateParameters {
        let temperature = max(0, temperature ?? 0.7)
        let topP = min(1, max(0.01, topP ?? 0.95))
        let topK = max(0, topK ?? 40)
        let maxTokens = min(max(1, maxTokens ?? 1024), 8192)
        return GenerateParameters(
            maxTokens: maxTokens,
            temperature: temperature,
            topP: topP,
            topK: topK,
            minP: 0,
            repetitionPenalty: nil
        )
    }
}

struct ChatMessageInput: Decodable {
    let role: String
    let content: String
}

// MARK: - Engine state

final class MLXEngine: @unchecked Sendable {
    let container: ModelContainer
    private let lock = NSLock()
    private var generating = false
    private var stopRequested = false
    private var activeTask: Task<Void, Never>?

    init(container: ModelContainer) {
        self.container = container
    }

    func beginGeneration() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if generating {
            return false
        }
        generating = true
        stopRequested = false
        activeTask = nil
        return true
    }

    func attach(_ task: Task<Void, Never>) {
        lock.lock()
        let shouldCancel = stopRequested
        activeTask = task
        lock.unlock()
        if shouldCancel {
            task.cancel()
        }
    }

    func endGeneration() {
        lock.lock()
        generating = false
        stopRequested = false
        activeTask = nil
        lock.unlock()
    }

    func requestStop() {
        lock.lock()
        stopRequested = true
        let task = activeTask
        lock.unlock()
        task?.cancel()
    }

    var shouldStop: Bool {
        lock.lock()
        defer { lock.unlock() }
        return stopRequested
    }
}

// MARK: - Server

final class MLXServer: @unchecked Sendable {
    private let engine: MLXEngine
    private let queue = DispatchQueue(label: "uchqun.mlx.http.listener")
    private var listener: NWListener?

    init(engine: MLXEngine) {
        self.engine = engine
    }

    func start(host: String, port: UInt16) throws {
        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true
        guard let nwPort = NWEndpoint.Port(rawValue: port) else {
            fail("invalid port \(port)")
        }
        params.requiredLocalEndpoint = .hostPort(
            host: NWEndpoint.Host(host),
            port: nwPort
        )
        let listener = try NWListener(using: params)
        self.listener = listener
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else {
                connection.cancel()
                return
            }
            let http = HTTPConnection(connection: connection)
            http.start { request, httpConnection in
                self.handle(request, httpConnection)
            }
        }
        listener.stateUpdateHandler = { state in
            switch state {
            case .ready:
                print("mlx-server listening on \(host):\(port)")
                fflush(stdout)
            case .failed(let error):
                fail("listener failed: \(error.localizedDescription)")
            default:
                break
            }
        }
        listener.start(queue: queue)
    }

    private func handle(_ request: HTTPRequest, _ connection: HTTPConnection) {
        switch (request.method, request.path) {
        case ("GET", "/health"):
            connection.sendJSON(
                status: 200,
                statusText: "OK",
                object: ["status": "ok"]
            )
        case ("GET", "/v1/models"):
            connection.sendJSON(
                status: 200,
                statusText: "OK",
                object: [
                    "object": "list",
                    "data": [
                        ["id": "uchqun-local", "object": "model", "owned_by": "uchqun"]
                    ],
                ]
            )
        case ("POST", "/v1/chat/completions"):
            handleChat(request, connection)
        default:
            connection.sendJSON(
                status: 404,
                statusText: "Not Found",
                object: ["error": ["message": "Not found"]]
            )
        }
    }

    private func handleChat(_ request: HTTPRequest, _ connection: HTTPConnection) {
        let completion: ChatCompletionRequest
        do {
            completion = try JSONDecoder().decode(ChatCompletionRequest.self, from: request.body)
        } catch {
            connection.sendJSON(
                status: 400,
                statusText: "Bad Request",
                object: ["error": ["message": "Invalid chat request body"]]
            )
            return
        }
        let chatMessages = completion.chatMessages()
        guard !chatMessages.isEmpty else {
            connection.sendJSON(
                status: 400,
                statusText: "Bad Request",
                object: ["error": ["message": "messages must not be empty"]]
            )
            return
        }
        guard engine.beginGeneration() else {
            connection.sendJSON(
                status: 429,
                statusText: "Too Many Requests",
                object: ["error": ["message": "MLX is already generating a response"]]
            )
            return
        }

        let engine = self.engine
        let container = engine.container
        let parameters = completion.generateParameters()
        connection.startEventStream()

        let task = Task {
            let chat = ChatSession(container, generateParameters: parameters)
            var finishReason = "stop"
            var errorMessage: String?
            do {
                let stream = chat.streamResponse(to: chatMessages)
                for try await chunk in stream {
                    if Task.isCancelled || engine.shouldStop {
                        finishReason = "stopped"
                        break
                    }
                    if chunk.isEmpty {
                        continue
                    }
                    if let event = Self.sseContent(chunk) {
                        connection.sendEvent(event) {
                            engine.requestStop()
                        }
                    }
                }
                if Task.isCancelled || engine.shouldStop {
                    finishReason = "stopped"
                }
                await chat.synchronize()
            } catch is CancellationError {
                finishReason = "stopped"
            } catch {
                if Task.isCancelled || engine.shouldStop {
                    finishReason = "stopped"
                } else {
                    errorMessage = error.localizedDescription
                }
            }

            if let errorMessage {
                if let event = Self.sseError(errorMessage) {
                    connection.sendEvent(event) {}
                }
            } else if let event = Self.sseFinish(finishReason) {
                connection.sendEvent(event) {}
            }
            connection.finishEventStream(after: Data("data: [DONE]\n\n".utf8))
            engine.endGeneration()
        }
        engine.attach(task)
    }

    private static func sseEvent(_ object: [String: Any]) -> Data? {
        guard let json = try? JSONSerialization.data(withJSONObject: object) else {
            return nil
        }
        var data = Data("data: ".utf8)
        data.append(json)
        data.append(Data("\n\n".utf8))
        return data
    }

    private static func sseContent(_ content: String) -> Data? {
        sseEvent([
            "id": "chatcmpl-local",
            "object": "chat.completion.chunk",
            "created": Int(Date().timeIntervalSince1970),
            "model": "uchqun-local",
            "choices": [
                [
                    "index": 0,
                    "delta": ["content": content],
                    "finish_reason": NSNull(),
                ]
            ],
        ])
    }

    private static func sseFinish(_ reason: String) -> Data? {
        sseEvent([
            "id": "chatcmpl-local",
            "object": "chat.completion.chunk",
            "created": Int(Date().timeIntervalSince1970),
            "model": "uchqun-local",
            "choices": [
                [
                    "index": 0,
                    "delta": [String: Any](),
                    "finish_reason": reason,
                ]
            ],
        ])
    }

    private static func sseError(_ message: String) -> Data? {
        sseEvent(["error": ["message": message]])
    }
}

// MARK: - Entry point

final class ServerHolder: @unchecked Sendable {
    var server: MLXServer?
}

let options = parseOptions()
let modelURL = URL(fileURLWithPath: options.modelPath)
var isDirectory: ObjCBool = false
guard FileManager.default.fileExists(atPath: modelURL.path, isDirectory: &isDirectory),
    isDirectory.boolValue
else {
    fail("model folder not found: \(options.modelPath)")
}
guard FileManager.default.fileExists(
    atPath: modelURL.appendingPathComponent("config.json").path
) else {
    fail("config.json not found in \(options.modelPath)")
}

let holder = ServerHolder()
Task {
    do {
        let container = try await LLMModelFactory.shared.loadContainer(
            from: modelURL,
            using: #huggingFaceTokenizerLoader()
        )
        let server = MLXServer(engine: MLXEngine(container: container))
        try server.start(host: options.host, port: options.port)
        holder.server = server
    } catch {
        fail("failed to start server: \(error.localizedDescription)")
    }
}
dispatchMain()
