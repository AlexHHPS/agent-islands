import Foundation

/// Pi driven through `pi --mode rpc`: one long-lived process per session, JSON lines both ways.
///
/// Assumed, not verified against a real Pi (none is installed here): `--tools read,edit,write,bash` limits the built-in tools Pi offers.
/// Only bare `Read`, `Edit`, `Write` and `Bash` map to it; Pi cannot scope a tool, so a pattern such as `Bash(node --test*)`
/// enables nothing, and a request where nothing maps is refused with tools_unenforceable.
///
/// Pi is not installed on the Mac this was built on, so the RPC messages below are assumed from Pi's RPC mode and
/// exercised only against tests/fixtures/fake-pi:
/// - launch: `pi --mode rpc --session-dir <projectRoot>/.islands-pi --tools <names>`, plus `--continue` to reopen the latest session there.
/// - stdin: `{"id","type":"get_state"}`, `{"id","type":"prompt","message"}`, `{"type":"abort"}`.
/// - stdout responses: `{"type":"response","id","command","success","data"?,"error"?}`; `get_state` data carries `sessionId`.
/// - stdout events: `tool_execution_start {toolCallId, toolName, args}`, `tool_execution_end {toolCallId, result:{content:[{type:"text",text}]}, isError}`,
///   `message_end {message:{role, content:[{type:"text",text}], stopReason, errorMessage?}}`, `agent_end` (end of the turn).
/// A turn's status is its last assistant `stopReason` (`aborted` → interrupted, `error` → failed). Interrupt sends `abort`;
/// if the turn has not ended 5 s later the process group is terminated and the exit confirms it.
/// No `--provider`/`--model` flags are passed: the session context carries no recipe model, so Pi uses its own default.
final class PiAdapter: HarnessAdapter {
    let capabilities = HarnessCapabilities(supportsResume: true, supportsInterrupt: true, supportsInteractiveApproval: false, supportsStructuredUsage: false, supportsAttachments: false)
    var onEvent: ((String, [String: Any]) -> Void)?
    private let context: HarnessContext, executable: String, environment: [String: String]
    private let lock = NSLock()
    private var sessionId: String?
    private var conversationExists: Bool
    private var process: ManagedProcess?
    private var turnActive = false, interruptRequested = false, turnGeneration = 0, nextRequestId = 1
    private var lastText = "", stopReason: String?, errorMessage: String?, stderrTail = ""

    init(context: HarnessContext, executable: String, environment: [String: String]) {
        self.context = context; self.executable = executable; self.environment = environment
        sessionId = context.providerSessionId; conversationExists = context.providerSessionId != nil
    }

    var providerSessionId: String? { lock.lock(); defer { lock.unlock() }; return sessionId }
    var runningProcess: ManagedProcess? { lock.lock(); defer { lock.unlock() }; return process }

    /// The Pi tool names the request's allowedTools grant, in request order.
    static func tools(_ allowedTools: [String]) -> [String] {
        var names: [String] = []
        for tool in allowedTools.map({ $0.lowercased() }) where ["read", "edit", "write", "bash"].contains(tool) && !names.contains(tool) { names.append(tool) }
        return names
    }
    func start(prompt: String) throws { try runTurn(prompt) }
    func send(prompt: String) throws { try runTurn(prompt) }

    func resume(providerSessionId: String) throws {
        lock.lock(); defer { lock.unlock() }
        guard !turnActive else { throw ManagedSessionError(code: "busy", message: "The session is still working on a turn.") }
        sessionId = providerSessionId; conversationExists = true
    }

    func interrupt() {
        lock.lock()
        guard turnActive else { lock.unlock(); return }
        interruptRequested = true
        let generation = turnGeneration
        write(["type": "abort"])
        lock.unlock()
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 5) { [weak self] in
            guard let self else { return }
            self.lock.lock(); let stuck = self.turnActive && self.turnGeneration == generation ? self.process : nil; self.lock.unlock()
            stuck?.terminateGroup()
        }
    }

    func close() {
        lock.lock(); let running = process; if turnActive { interruptRequested = true }; lock.unlock()
        running?.terminateGroup()
    }

    private func runTurn(_ prompt: String) throws {
        lock.lock(); defer { lock.unlock() }
        guard !turnActive else { throw ManagedSessionError(code: "busy", message: "The session is still working on a turn.") }
        if process == nil {
            let tools = PiAdapter.tools(context.allowedTools)
            guard !tools.isEmpty else { throw ManagedSessionError(code: "tools_unenforceable", message: "Pi can only be limited to whole Read, Edit, Write or Bash tools; allow at least one.") }
            stderrTail = ""
            let arguments = ["--mode", "rpc", "--session-dir", context.projectRoot + "/.islands-pi", "--tools", tools.joined(separator: ",")] + (conversationExists ? ["--continue"] : [])
            process = try ManagedProcess(executable: executable, arguments: arguments, directory: context.projectRoot, environment: environment, input: Data(), keepInputOpen: true,
                                         onLine: { [weak self] in self?.receive($0) }, onStderr: { [weak self] in self?.receiveStderr($0) }, onExit: { [weak self] in self?.finish($0) })
            command(["type": "get_state"])
        }
        turnActive = true; interruptRequested = false; turnGeneration += 1
        lastText = ""; stopReason = nil; errorMessage = nil
        command(["type": "prompt", "message": prompt])
    }

    /// Writes one RPC command with a fresh id; the caller holds `lock`.
    private func command(_ body: [String: Any]) {
        write(body.merging(["id": String(nextRequestId)]) { $1 }); nextRequestId += 1
    }

    private func write(_ message: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: message) else { return }
        process?.writeInput(data + Data([10]))
    }

    private func receiveStderr(_ line: Data) {
        lock.lock(); stderrTail = String((stderrTail + String(decoding: line, as: UTF8.self) + "\n").suffix(4000)); lock.unlock()
    }

    private func receive(_ line: Data) {
        guard let event = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else { return }
        lock.lock()
        var events: [(String, [String: Any])] = []
        switch event["type"] as? String {
        case "response":
            if event["command"] as? String == "get_state", let id = (event["data"] as? [String: Any])?["sessionId"] as? String { sessionId = id; conversationExists = true }
            if event["command"] as? String == "prompt", event["success"] as? Bool == false, turnActive {
                events = [("error", ["message": clipped(event["error"] as? String ?? "Pi rejected the prompt.", 4000)])] + endTurn("failed")
            }
        case "message_end":
            let message = event["message"] as? [String: Any] ?? [:]
            if message["role"] as? String == "assistant" {
                stopReason = message["stopReason"] as? String; errorMessage = message["errorMessage"] as? String
                let text = PiAdapter.text(message["content"])
                if !text.isEmpty { lastText = text; events = [("message", ["role": "assistant", "text": clipped(text)])] }
            }
        case "tool_execution_start":
            events = [("tool", ["name": event["toolName"] as? String ?? "", "id": event["toolCallId"] as? String ?? "", "input": event["args"] ?? [:]])]
        case "tool_execution_end":
            let output = PiAdapter.text((event["result"] as? [String: Any])?["content"])
            events = [("command_output", ["toolUseId": event["toolCallId"] as? String ?? "", "text": clipped(output), "isError": event["isError"] as? Bool ?? false])]
        case "agent_end" where turnActive:
            if stopReason == "error" { events.append(("error", ["message": clipped(errorMessage ?? "Pi reported an error.", 4000)])) }
            events += endTurn(stopReason == "aborted" || interruptRequested ? "interrupted" : stopReason == "error" ? "failed" : "completed")
        default: break
        }
        lock.unlock()
        for (type, data) in events { onEvent?(type, data) }
    }

    /// Closes the current turn with its one `result`; the caller holds `lock`.
    private func endTurn(_ status: String, _ extra: [String: Any] = [:]) -> [(String, [String: Any])] {
        turnActive = false
        return [("result", extra.merging(["status": status, "text": clipped(lastText)]) { $1 })]
    }

    private func finish(_ exitCode: Int32) {
        lock.lock()
        process = nil
        let active = turnActive, interrupted = interruptRequested, tail = stderrTail
        var events: [(String, [String: Any])] = []
        if active {
            if !interrupted { events.append(("error", ["message": clipped(tail.isEmpty ? "Pi exited with code \(exitCode)." : tail, 4000)])) }
            events += endTurn(interrupted ? "interrupted" : "failed", ["exitCode": Int(exitCode)])
        }
        lock.unlock()
        for (type, data) in events { onEvent?(type, data) }
    }

    private static func text(_ content: Any?) -> String {
        (content as? [[String: Any]] ?? []).filter { $0["type"] as? String == "text" }.compactMap { $0["text"] as? String }.joined(separator: "\n")
    }
}
