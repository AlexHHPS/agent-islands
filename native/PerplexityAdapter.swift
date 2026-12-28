import Foundation

final class PerplexityAdapter: HarnessAdapter {
    let capabilities = HarnessCapabilities(supportsResume: false, supportsInterrupt: true, supportsInteractiveApproval: false, supportsStructuredUsage: true, supportsAttachments: false)
    var onEvent: ((String, [String: Any]) -> Void)?
    private let context: HarnessContext, executable: String, environment: [String: String]
    private let lock = NSLock()
    private var sessionId: String?
    private var usage: [String: Any]?
    private var process: ManagedProcess?
    private var interruptRequested = false
    private var lastText = "", announced: Set<String> = [], stderrTail = ""

    init(context: HarnessContext, executable: String, environment: [String: String]) {
        self.context = context; self.executable = executable; self.environment = environment
    }

    var providerSessionId: String? { lock.lock(); defer { lock.unlock() }; return sessionId }
    var runningProcess: ManagedProcess? { lock.lock(); defer { lock.unlock() }; return process }

    func start(prompt: String) throws { try runTurn(prompt) }
    func send(prompt: String) throws { try runTurn(prompt) }

    func resume(providerSessionId: String) throws {
        throw ManagedSessionError(code: "not_resumable", message: "Perplexity requires a new session to set effort.")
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
        let effort = environment["AI_PERPLEXITY_EFFORT"] ?? "low"
        let timeout = environment["AI_PERPLEXITY_TIMEOUT"] ?? "30m"
        guard ["low", "medium", "high"].contains(effort),
              timeout.range(of: #"^[1-9][0-9]{0,4}[smh]\z"#, options: .regularExpression) != nil else {
            throw ManagedSessionError(code: "invalid_request", message: "Perplexity requires low, medium or high effort and a positive timeout such as 30m.")
        }
        let arguments = ["computer", "exec", "--json", "--usage", "--effort", effort, "--timeout", timeout]
        sessionId = nil; usage = nil
        interruptRequested = false; lastText = ""; announced = []; stderrTail = ""
        process = try ManagedProcess(executable: executable, arguments: arguments, directory: context.projectRoot, environment: environment, input: Data(prompt.utf8),
                                     onLine: { [weak self] in self?.receive($0) }, onStderr: { [weak self] in self?.receiveStderr($0) }, onExit: { [weak self] in self?.finish($0) })
    }

    private func receiveStderr(_ line: Data) {
        lock.lock(); stderrTail = String((stderrTail + String(decoding: line, as: UTF8.self) + "\n").suffix(4000)); lock.unlock()
    }

    private func receive(_ line: Data) {
        guard let entry = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else { return }
        lock.lock()
        var events: [(String, [String: Any])] = []
        switch entry["type"] as? String {
        case "session.started": sessionId = entry["thread_id"] as? String
        case "turn.usage":
            usage = entry.filter { ["turn_credits", "credits", "estimated", "stable", "error"].contains($0.key) }
        case "item.started", "item.completed":
            guard let item = entry["item"] as? [String: Any], let id = item["id"] as? String else { break }
            let completed = entry["type"] as? String == "item.completed"
            switch item["kind"] as? String {
            case "step":
                let title = clipped(item["title"] as? String ?? "")
                if announced.insert(id).inserted {
                    events.append(("tool", ["name": item["tool_name"] as? String ?? title, "id": id, "input": ["title": title]]))
                }
                if completed {
                    let status = item["status"] as? String ?? "unknown"
                    events.append(("command_output", ["toolUseId": id, "text": status, "isError": status == "failed"]))
                }
            case "answer_markdown", "note", "update":
                if completed, let text = item["markdown"] as? String {
                    if item["kind"] as? String == "answer_markdown" { lastText = text }
                    events.append(("message", ["role": "assistant", "text": clipped(text)]))
                }
            default: break
            }
        case "error": stderrTail = entry["error"] as? String ?? stderrTail
        default: break
        }
        lock.unlock()
        for (type, data) in events { onEvent?(type, data) }
    }

    private func finish(_ exitCode: Int32) {
        lock.lock()
        let interrupted = interruptRequested, text = lastText, tail = stderrTail
        var result: [String: Any] = ["status": interrupted ? "interrupted" : exitCode == 0 ? "completed" : "failed", "text": clipped(text), "exitCode": Int(exitCode)]
        result["usage"] = usage
        process = nil; lock.unlock()
        if !interrupted, exitCode != 0 {
            let reasons: [Int32: String] = [
                6: "Perplexity CLI access is not enabled for this account.",
                8: "Perplexity CLI update required.",
                9: "Perplexity credits exhausted or spending limit reached.",
                124: "Perplexity timeout. Check the remote session before retrying."
            ]
            onEvent?("error", ["message": reasons[exitCode] ?? clipped(tail.isEmpty ? "Perplexity exited with code \(exitCode)." : tail, 4000)])
        }
        onEvent?("result", result)
    }
}
