import Foundation

/// Perplexity Computer driven through `perplexity computer exec --json` (NDJSON on stdout, the prompt on stdin).
///
/// One process per turn. The first turn starts a session on this device in the job's folder; every later turn
/// continues it with `--resume` and the session id from `session.started`, so the agent keeps its context.
/// The agent runs in Perplexity's cloud and its tools run here as the current user: the CLI takes no tool list
/// and `-C` does not confine it, so `allowedTools` cannot be enforced. Requests for approval are declined
/// (`--on-interaction deny`) and the turn goes on. There is no credit cap per turn: `--timeout` bounds the time,
/// and `turn.usage` reports the credits once the turn ends. Model and effort come from the profile's own
/// `config.toml` (`defaults.model`, `defaults.effort`).
final class PerplexityAdapter: HarnessAdapter {
    let capabilities = HarnessCapabilities(supportsResume: true, supportsInterrupt: true, supportsInteractiveApproval: false, supportsStructuredUsage: true, supportsAttachments: false)
    var onEvent: ((String, [String: Any]) -> Void)?
    private let context: HarnessContext, executable: String, environment: [String: String]
    private let lock = NSLock()
    private var sessionId: String?
    private var usage: [String: Any]?
    private var process: ManagedProcess?
    private var interruptRequested = false
    private var lastText = "", announced: Set<String> = [], stderrTail = "", failure: String?

    init(context: HarnessContext, executable: String, environment: [String: String]) {
        self.context = context; self.executable = executable; self.environment = environment
        sessionId = context.providerSessionId
    }

    var providerSessionId: String? { lock.lock(); defer { lock.unlock() }; return sessionId }
    var runningProcess: ManagedProcess? { lock.lock(); defer { lock.unlock() }; return process }

    func start(prompt: String) throws { try runTurn(prompt) }
    func send(prompt: String) throws { try runTurn(prompt) }

    func resume(providerSessionId: String) throws {
        lock.lock(); defer { lock.unlock() }
        guard process == nil else { throw ManagedSessionError(code: "busy", message: "The session is still working on a turn.") }
        sessionId = providerSessionId
    }

    /// SIGINT makes the CLI ask the server to stop the turn; the group is terminated if it has not exited 5 s later.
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
        let timeout = environment["AI_PERPLEXITY_TIMEOUT"] ?? "1h"
        guard timeout.range(of: #"^[1-9][0-9]{0,4}[smh]\z"#, options: .regularExpression) != nil else {
            throw ManagedSessionError(code: "invalid_request", message: "AI_PERPLEXITY_TIMEOUT must be a positive duration such as 30m.")
        }
        var arguments = ["computer", "exec", "--json", "--usage", "--on-interaction", "deny", "--no-save-assets", "--timeout", timeout]
        // A resumed session keeps its device, folder and model, and takes none of the new-session options.
        if let sessionId { arguments += ["--resume", sessionId] }
        else { arguments += ["--device", "here", "-C", context.projectRoot, "--no-project"] }
        usage = nil; failure = nil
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
        case "session.started": if let id = entry["thread_id"] as? String { sessionId = id }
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
            case "diff":
                if completed, announced.insert(id).inserted, let path = item["path"] as? String {
                    events.append(("tool", ["name": "edit", "id": id, "input": ["title": clipped(path)]]))
                }
            case "answer_markdown", "note", "update":
                if completed, let text = item["markdown"] as? String {
                    if item["kind"] as? String == "answer_markdown" { lastText = text }
                    events.append(("message", ["role": "assistant", "text": clipped(text)]))
                }
            default: break
            }
        case "turn.failed":
            if let error = entry["error"] as? [String: Any] { failure = Self.reason(error["code"] as? String, error["message"] as? String) }
        case "error": failure = Self.reason(entry["code"] as? String, entry["error"] as? String)
        default: break
        }
        lock.unlock()
        for (type, data) in events { onEvent?(type, data) }
    }

    /// What the owner has to do, by the CLI's error code; the CLI's own text for the others.
    private static func reason(_ code: String?, _ message: String?) -> String? {
        switch code {
        case "sign_in_required", "credentials_rejected": return "Perplexity is not signed in for this profile. Run perplexity login with the profile's PPLX_HOME."
        case "interaction_required": return "Perplexity stopped to ask for input that a headless turn cannot give. Open the session on the web to answer it."
        case "not_enabled": return "Perplexity CLI access is not enabled for this account."
        case "update_required": return "Perplexity CLI update required. Run perplexity update."
        case "credits_exhausted": return "Perplexity credits exhausted or spending limit reached."
        default: return message.flatMap { $0.isEmpty ? nil : $0 }
        }
    }

    private func finish(_ exitCode: Int32) {
        lock.lock()
        let interrupted = interruptRequested, text = lastText, tail = stderrTail, reported = failure
        var result: [String: Any] = ["status": interrupted ? "interrupted" : exitCode == 0 ? "completed" : "failed", "text": clipped(text), "exitCode": Int(exitCode)]
        result["usage"] = usage
        process = nil; lock.unlock()
        if !interrupted, exitCode != 0 {
            let byExit: [Int32: String] = [
                3: Self.reason("sign_in_required", nil) ?? "", 4: Self.reason("credentials_rejected", nil) ?? "", 5: Self.reason("interaction_required", nil) ?? "",
                6: Self.reason("not_enabled", nil) ?? "", 7: "Perplexity is temporarily unavailable. Retry later.", 8: Self.reason("update_required", nil) ?? "",
                9: Self.reason("credits_exhausted", nil) ?? "", 124: "Perplexity timeout. Check the remote session before retrying."
            ]
            onEvent?("error", ["message": byExit[exitCode] ?? clipped(reported ?? (tail.isEmpty ? "Perplexity exited with code \(exitCode)." : tail), 4000)])
        }
        onEvent?("result", result)
    }
}
