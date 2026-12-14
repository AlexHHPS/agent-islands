import Foundation

/// Codex driven through `codex app-server` over stdio JSON-RPC (protocol pinned in tests/fixtures/codex-app-server-protocol.json).
///
/// One server process per session: `initialize`, then `thread/start` (or `thread/resume` with the stored thread id),
/// then one `turn/start` per prompt. A turn ends with its `turn/completed` status, never with the stream closing.
/// Interrupt is `turn/interrupt`, confirmed by that turn's `interrupted` status; if the turn has not ended 5 s later,
/// the process group is terminated and the exit confirms it. Approvals are never,
/// so no approval request can block a headless turn; any that still arrives is declined.
/// Codex takes no tool list: the sandbox is the only limit. It is workspace-write unless the request allows a bare
/// `Bash` (the open terminal other harnesses get), which lifts it so simulators, emulators and adb can be reached.
final class CodexAdapter: HarnessAdapter {
    let capabilities = HarnessCapabilities(supportsResume: true, supportsInterrupt: true, supportsInteractiveApproval: false, supportsStructuredUsage: true, supportsAttachments: false)
    var onEvent: ((String, [String: Any]) -> Void)?
    private let context: HarnessContext, executable: String, environment: [String: String]
    private let lock = NSLock()
    private var threadId: String?
    private var server: ManagedProcess?
    private var threadReady = false
    private var pendingPrompt: String?
    private var turnActive = false, turnId: String?, interruptRequested = false, turnGeneration = 0
    private var nextRequestId = 1, requests: [Int: String] = [:]
    private var lastText = "", usage: Any?, stderrTail = ""

    init(context: HarnessContext, executable: String, environment: [String: String]) {
        self.context = context; self.executable = executable; self.environment = environment
        threadId = context.providerSessionId
    }

    var providerSessionId: String? { lock.lock(); defer { lock.unlock() }; return threadId }
    var runningProcess: ManagedProcess? { lock.lock(); defer { lock.unlock() }; return server }
    func start(prompt: String) throws { try runTurn(prompt) }
    func send(prompt: String) throws { try runTurn(prompt) }

    func resume(providerSessionId: String) throws {
        lock.lock(); defer { lock.unlock() }
        guard !turnActive else { throw ManagedSessionError(code: "busy", message: "The session is still working on a turn.") }
        threadId = providerSessionId
    }

    func interrupt() {
        lock.lock()
        guard turnActive else { lock.unlock(); return }
        interruptRequested = true
        let generation = turnGeneration
        if let turnId, let threadId { request("turn/interrupt", ["threadId": threadId, "turnId": turnId]) }
        lock.unlock()
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 5) { [weak self] in
            guard let self else { return }
            self.lock.lock(); let stuck = self.turnActive && self.turnGeneration == generation ? self.server : nil; self.lock.unlock()
            stuck?.terminateGroup()
        }
    }

    func close() {
        lock.lock(); let running = server; if turnActive { interruptRequested = true }; lock.unlock()
        running?.terminateGroup()
    }

    private func runTurn(_ prompt: String) throws {
        lock.lock(); defer { lock.unlock() }
        guard !turnActive else { throw ManagedSessionError(code: "busy", message: "The session is still working on a turn.") }
        if server == nil {
            stderrTail = ""; threadReady = false
            server = try ManagedProcess(executable: executable, arguments: ["app-server"], directory: context.projectRoot, environment: environment, input: Data(), keepInputOpen: true,
                                        onLine: { [weak self] in self?.receive($0) }, onStderr: { [weak self] in self?.receiveStderr($0) }, onExit: { [weak self] in self?.finish($0) })
            let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "development"
            request("initialize", ["clientInfo": ["name": "agent-islands", "title": "Agent Islands", "version": version]])
        }
        turnActive = true; turnId = nil; interruptRequested = false; turnGeneration += 1
        pendingPrompt = prompt; lastText = ""; usage = nil
        if threadReady { startPendingTurn() }
    }

    /// Writes one JSON-RPC request; the caller holds `lock`.
    private func request(_ method: String, _ params: [String: Any]) {
        let id = nextRequestId; nextRequestId += 1; requests[id] = method
        write(["id": id, "method": method, "params": params])
    }

    private func write(_ message: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: message) else { return }
        server?.writeInput(data + Data([10]))
    }

    private func startPendingTurn() {
        guard let threadId, let prompt = pendingPrompt else { return }
        pendingPrompt = nil
        request("turn/start", ["threadId": threadId, "input": [["type": "text", "text": prompt, "text_elements": [String]()]]])
    }

    private func receiveStderr(_ line: Data) {
        lock.lock(); stderrTail = String((stderrTail + String(decoding: line, as: UTF8.self) + "\n").suffix(4000)); lock.unlock()
    }

    private func receive(_ line: Data) {
        guard let message = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else { return }
        lock.lock()
        var events: [(String, [String: Any])] = []
        if let id = message["id"], let method = message["method"] as? String {
            write(method.hasSuffix("requestApproval") ? ["id": id, "result": ["decision": "decline"]] : ["id": id, "error": ["code": -32601, "message": "Agent Islands does not handle this request."]])
        } else if let id = message["id"] as? Int, let method = requests.removeValue(forKey: id) {
            let error = message["error"].map { ($0 as? [String: Any])?["message"] as? String ?? "Codex rejected the request." }
            events = responded(method, result: message["result"] as? [String: Any] ?? [:], error: error)
        } else if let method = message["method"] as? String {
            events = notified(method, message["params"] as? [String: Any] ?? [:])
        }
        lock.unlock()
        for (type, data) in events { onEvent?(type, data) }
    }

    /// Handles the answer to one of our requests; the caller holds `lock`.
    private func responded(_ method: String, result: [String: Any], error: String?) -> [(String, [String: Any])] {
        if let error {
            guard turnActive, method != "turn/interrupt" else { return [] }
            // Without a thread the server is of no further use. The turn fails with this error and the thread id is kept,
            // so the next turn retries the same conversation instead of silently starting another.
            if method != "turn/start" { server?.terminateGroup() }
            return [("error", ["message": clipped(error, 4000)])] + endTurn("failed")
        }
        switch method {
        case "initialize":
            write(["method": "initialized"])
            var params: [String: Any] = ["cwd": context.projectRoot, "sandbox": context.allowedTools.contains("Bash") ? "danger-full-access" : "workspace-write", "approvalPolicy": "never"]
            if let threadId { params["threadId"] = threadId; params["excludeTurns"] = true; request("thread/resume", params) } else { request("thread/start", params) }
        case "thread/start", "thread/resume":
            threadId = (result["thread"] as? [String: Any])?["id"] as? String ?? threadId
            threadReady = true
            if turnActive && interruptRequested { pendingPrompt = nil; return endTurn("interrupted") }
            if turnActive { startPendingTurn() }
        case "turn/start":
            turnId = (result["turn"] as? [String: Any])?["id"] as? String
            if interruptRequested, let turnId, let threadId { request("turn/interrupt", ["threadId": threadId, "turnId": turnId]) }
        default: break
        }
        return []
    }

    /// Handles one server notification; the caller holds `lock`.
    private func notified(_ method: String, _ params: [String: Any]) -> [(String, [String: Any])] {
        switch method {
        case "item/started", "item/completed":
            guard let item = params["item"] as? [String: Any] else { return [] }
            if method == "item/completed", item["type"] as? String == "agentMessage" { lastText = item["text"] as? String ?? lastText }
            return CodexAdapter.normalized(item, completed: method == "item/completed")
        case "thread/tokenUsage/updated":
            usage = (params["tokenUsage"] as? [String: Any])?["last"]
        case "error":
            guard params["willRetry"] as? Bool != true, let error = params["error"] as? [String: Any] else { return [] }
            return [("error", ["message": clipped(error["message"] as? String ?? "Codex reported an error.", 4000)])]
        case "turn/completed":
            guard turnActive, let turn = params["turn"] as? [String: Any], turnId == nil || turn["id"] as? String == turnId else { return [] }
            let status = turn["status"] as? String
            var extra: [String: Any] = [:]
            if let duration = turn["durationMs"] as? Int { extra["durationMs"] = duration }
            if let message = (turn["error"] as? [String: Any])?["message"] as? String { extra["error"] = clipped(message, 4000) }
            return endTurn(status == "completed" ? "completed" : status == "interrupted" || interruptRequested ? "interrupted" : "failed", extra)
        default: break
        }
        return []
    }

    /// Closes the current turn with its one `result`; the caller holds `lock`.
    private func endTurn(_ status: String, _ extra: [String: Any] = [:]) -> [(String, [String: Any])] {
        turnActive = false; turnId = nil; pendingPrompt = nil
        var data = extra.merging(["status": status, "text": clipped(lastText)]) { $1 }
        if let usage { data["usage"] = usage }
        return [("result", data)]
    }

    private func finish(_ exitCode: Int32) {
        lock.lock()
        server = nil; threadReady = false; requests.removeAll()
        let active = turnActive, interrupted = interruptRequested, tail = stderrTail
        var events: [(String, [String: Any])] = []
        if active {
            if !interrupted { events.append(("error", ["message": clipped(tail.isEmpty ? "Codex exited with code \(exitCode)." : tail, 4000)])) }
            events += endTurn(interrupted ? "interrupted" : "failed", ["exitCode": Int(exitCode)])
        }
        lock.unlock()
        for (type, data) in events { onEvent?(type, data) }
    }

    /// Maps a Codex thread item to the normalized `tool` (when it starts) and `message`/`command_output` (when it completes) events.
    static func normalized(_ item: [String: Any], completed: Bool) -> [(String, [String: Any])] {
        let id = item["id"] as? String ?? "", failed = item["status"] as? String != "completed"
        switch (item["type"] as? String, completed) {
        case ("agentMessage", true):
            return [("message", ["role": "assistant", "text": clipped(item["text"] as? String ?? "")])]
        case ("commandExecution", false):
            return [("tool", ["name": "shell", "id": id, "input": ["command": item["command"] as? String ?? "", "cwd": item["cwd"] as? String ?? ""]])]
        case ("commandExecution", true):
            return [("command_output", ["toolUseId": id, "text": clipped(item["aggregatedOutput"] as? String ?? ""), "isError": failed || (item["exitCode"] as? Int ?? 0) != 0])]
        case ("fileChange", let done):
            let paths = (item["changes"] as? [[String: Any]] ?? []).compactMap { $0["path"] as? String }
            return done ? [("command_output", ["toolUseId": id, "text": paths.joined(separator: "\n"), "isError": failed])] : [("tool", ["name": "apply_patch", "id": id, "input": ["paths": paths]])]
        case ("mcpToolCall", false):
            return [("tool", ["name": "\(item["server"] as? String ?? "").\(item["tool"] as? String ?? "")", "id": id, "input": item["arguments"] ?? [:]])]
        case ("mcpToolCall", true):
            let error = (item["error"] as? [String: Any])?["message"] as? String
            let result = item["result"].flatMap { JSONSerialization.isValidJSONObject($0) ? try? JSONSerialization.data(withJSONObject: $0) : nil }
            let output = error ?? result.map { String(decoding: $0, as: UTF8.self) } ?? ""
            return [("command_output", ["toolUseId": id, "text": clipped(output), "isError": failed])]
        default: return []
        }
    }
}
