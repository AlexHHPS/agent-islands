import Foundation

/// Mistral Vibe driven through `vibe -p --output streaming`, one process per turn (checked against Vibe 3.2.3).
///
/// - launch: `vibe -p --output streaming --workdir <projectRoot> --session-id <uuid> --auto-approve --enabled-tools <name>…`, the prompt on stdin;
///   later turns and a resumed session replace `--session-id` with `--resume <uuid>`. The uuid is chosen here, so it is known before the first line arrives.
/// - stdout: one journal entry per line. `message` entries with role `assistant` carry `content:[{type:"text",text}]`; `effect` entries carry
///   `toolCallId`, `detail:{toolName,input}` and `state:{status,outputText}` and are written once the tool call has settled.
/// The stream has no closing entry: a turn ends with the process exit code (0 completed, anything else failed).
/// Interrupt is SIGINT to the process group, which Vibe answers by cancelling its tool call and exiting 3; 5 s later the group is terminated.
///
/// Headless Vibe cannot ask, so the run is `--auto-approve` and the limit is `--enabled-tools`, which disables every tool it does not name
/// (MCP servers, web and subagents included). Only bare `Read`, `Edit`, `Write` and `Bash` map to it; Vibe cannot scope a tool from the command
/// line, so a pattern such as `Bash(node --test*)` enables nothing, and a request where nothing maps is refused with tools_unenforceable.
/// `--trust` is not passed: configuration inside the job worktree is not loaded.
final class VibeAdapter: HarnessAdapter {
    let capabilities = HarnessCapabilities(supportsResume: true, supportsInterrupt: true, supportsInteractiveApproval: false, supportsStructuredUsage: false, supportsAttachments: false)
    var onEvent: ((String, [String: Any]) -> Void)?
    private let context: HarnessContext, executable: String, environment: [String: String]
    private let lock = NSLock()
    private var sessionId: String?
    private var conversationExists: Bool
    private var process: ManagedProcess?
    private var interruptRequested = false
    private var lastText = "", announced: Set<String> = [], stderrTail = ""

    init(context: HarnessContext, executable: String, environment: [String: String]) {
        self.context = context; self.executable = executable; self.environment = environment
        sessionId = context.providerSessionId; conversationExists = context.providerSessionId != nil
    }

    var providerSessionId: String? { lock.lock(); defer { lock.unlock() }; return sessionId }
    var runningProcess: ManagedProcess? { lock.lock(); defer { lock.unlock() }; return process }

    /// The Vibe tool names the request's allowedTools grant, in request order; reading includes searching.
    static func tools(_ allowedTools: [String]) -> [String] {
        let granted = ["read": ["read_file", "grep"], "edit": ["edit"], "write": ["write_file"], "bash": ["bash"]]
        var names: [String] = []
        for tool in allowedTools.flatMap({ granted[$0.lowercased()] ?? [] }) where !names.contains(tool) { names.append(tool) }
        return names
    }
    func start(prompt: String) throws { try runTurn(prompt) }
    func send(prompt: String) throws { try runTurn(prompt) }

    func resume(providerSessionId: String) throws {
        lock.lock(); defer { lock.unlock() }
        guard process == nil else { throw ManagedSessionError(code: "busy", message: "The session is still working on a turn.") }
        sessionId = providerSessionId; conversationExists = true
    }

    func interrupt() {
        lock.lock(); let running = process; if running != nil { interruptRequested = true }; lock.unlock()
        guard let running else { return }
        running.signalGroup(SIGINT)
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 5) { running.terminateGroup() }
    }

    func close() {
        lock.lock(); let running = process; if running != nil { interruptRequested = true }; lock.unlock()
        running?.terminateGroup()
    }

    private func runTurn(_ prompt: String) throws {
        lock.lock(); defer { lock.unlock() }
        guard process == nil else { throw ManagedSessionError(code: "busy", message: "The session is still working on a turn.") }
        let tools = VibeAdapter.tools(context.allowedTools)
        guard !tools.isEmpty else { throw ManagedSessionError(code: "tools_unenforceable", message: "Vibe can only be limited to whole Read, Edit, Write or Bash tools; allow at least one.") }
        let id = sessionId ?? UUID().uuidString.lowercased()
        let arguments = ["-p", "--output", "streaming", "--workdir", context.projectRoot] + (conversationExists ? ["--resume", id] : ["--session-id", id]) + ["--auto-approve"] + tools.flatMap { ["--enabled-tools", $0] }
        interruptRequested = false; lastText = ""; announced = []; stderrTail = ""
        // The prompt goes through stdin: -p takes an optional value, and a prompt is never an argument.
        process = try ManagedProcess(executable: executable, arguments: arguments, directory: context.projectRoot, environment: environment, input: Data(prompt.utf8),
                                     onLine: { [weak self] in self?.receive($0) }, onStderr: { [weak self] in self?.receiveStderr($0) }, onExit: { [weak self] in self?.finish($0) })
        sessionId = id
    }

    private func receiveStderr(_ line: Data) {
        lock.lock(); stderrTail = String((stderrTail + String(decoding: line, as: UTF8.self) + "\n").suffix(4000)); lock.unlock()
    }

    private func receive(_ line: Data) {
        guard let entry = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else { return }
        lock.lock()
        // A session Vibe has written is resumed from then on, even if this turn fails later.
        if entry["sessionId"] as? String == sessionId { conversationExists = true }
        var events: [(String, [String: Any])] = []
        switch entry["type"] as? String {
        case "message" where entry["role"] as? String == "assistant":
            let text = (entry["content"] as? [[String: Any]] ?? []).filter { $0["type"] as? String == "text" }.compactMap { $0["text"] as? String }.joined(separator: "\n")
            if !text.isEmpty { lastText = text; events = [("message", ["role": "assistant", "text": clipped(text)])] }
        case "effect":
            let id = entry["toolCallId"] as? String ?? entry["id"] as? String ?? "", detail = entry["detail"] as? [String: Any] ?? [:], state = entry["state"] as? [String: Any] ?? [:]
            if announced.insert(id).inserted { events.append(("tool", ["name": detail["toolName"] as? String ?? "", "id": id, "input": detail["input"] ?? [:]])) }
            if let status = state["status"] as? String, ["completed", "failed", "cancelled"].contains(status) {
                events.append(("command_output", ["toolUseId": id, "text": clipped(state["outputText"] as? String ?? ""), "isError": status != "completed"]))
            }
        default: break
        }
        lock.unlock()
        for (type, data) in events { onEvent?(type, data) }
    }

    private func finish(_ exitCode: Int32) {
        lock.lock()
        let interrupted = interruptRequested, text = lastText, tail = stderrTail
        process = nil; lock.unlock()
        if !interrupted, exitCode != 0 { onEvent?("error", ["message": clipped(tail.isEmpty ? "Vibe exited with code \(exitCode)." : tail, 4000)]) }
        onEvent?("result", ["status": interrupted ? "interrupted" : exitCode == 0 ? "completed" : "failed", "text": clipped(text), "exitCode": Int(exitCode)])
    }
}
