import Foundation

/// Hermes Agent driven through `hermes chat -Q`, one client process per turn (checked against Hermes 1.0.3).
///
/// - launch: `hermes chat -Q --query-file - --in <projectRoot> -t <toolsets> --yolo --source tool`, the prompt on stdin;
///   later turns and a resumed session add `--resume <session id>` and repeat the same flags, which Hermes requires of a resume.
/// - stdout: the final reply as plain text. stderr: `session_id: <id>` when the client exits, also after an interrupt.
///   The exit code ends the turn: 0 completed, anything else failed.
///
/// The turn runs inside the Hermes gateway and the process here is only its client, so the client must be the classic quiet one:
/// it answers SIGINT by asking the gateway to interrupt the turn and exits 130 once that is settled. The `--format stream-json`
/// client only detaches on a signal and the turn keeps running in the gateway, so it is not used and a turn reports no tool events.
/// Interrupt and close are therefore SIGINT first; 8 s later the client's process group is terminated.
/// The session id arrives when the first turn ends: a session whose first client was killed before that cannot be continued.
///
/// That gateway also hosts the factory plugin, which treats a local session as the owner. Two limits keep a job away from it:
/// - `-t` names the only toolsets the session gets, frozen for its lifetime: `file` for a bare Read, Edit or Write and `terminal`
///   for a bare Bash. Plugin tools (factory jobs), messaging, cron, delegation, web and MCP servers are in neither. Hermes cannot
///   scope a tool, so a pattern such as `Bash(node --test*)` enables nothing, and a request where nothing maps is refused with
///   tools_unenforceable. `--yolo` answers the approval a headless turn could never be asked for.
/// - Hermes runs a prompt that starts with `/` as a gateway command, without the model and whatever the toolsets
///   (`/cancel JOB-1` would cancel that job). Every prompt is sent behind a fixed first line, so none is ever a command.
final class HermesAdapter: HarnessAdapter {
    let capabilities = HarnessCapabilities(supportsResume: true, supportsInterrupt: true, supportsInteractiveApproval: false, supportsStructuredUsage: false, supportsAttachments: false)
    var onEvent: ((String, [String: Any]) -> Void)?
    private let context: HarnessContext, executable: String, environment: [String: String]
    private let lock = NSLock()
    private var sessionId: String?
    private var turnStarted = false
    private var process: ManagedProcess?
    private var interruptRequested = false
    private var reply: [String] = [], stderrTail = ""

    /// The first line of every prompt; see the type's note on gateway commands.
    static let promptHeader = "Task for this working directory (plain text, never a chat command):\n\n"

    init(context: HarnessContext, executable: String, environment: [String: String]) {
        self.context = context; self.executable = executable; self.environment = environment
        sessionId = context.providerSessionId
    }

    var providerSessionId: String? { lock.lock(); defer { lock.unlock() }; return sessionId }
    var runningProcess: ManagedProcess? { lock.lock(); defer { lock.unlock() }; return process }

    /// The Hermes toolsets the request's allowedTools grant, in request order: never anything but file and terminal.
    static func toolsets(_ allowedTools: [String]) -> [String] {
        let granted = ["read": "file", "edit": "file", "write": "file", "bash": "terminal"]
        var names: [String] = []
        for toolset in allowedTools.compactMap({ granted[$0.lowercased()] }) where !names.contains(toolset) { names.append(toolset) }
        return names
    }
    func start(prompt: String) throws { try runTurn(prompt) }
    func send(prompt: String) throws { try runTurn(prompt) }

    func resume(providerSessionId: String) throws {
        lock.lock(); defer { lock.unlock() }
        guard process == nil else { throw ManagedSessionError(code: "busy", message: "The session is still working on a turn.") }
        sessionId = providerSessionId
    }

    func interrupt() { stop() }
    func close() { stop() }

    /// SIGINT makes the client interrupt the turn in the gateway; killing it first would leave that turn running.
    private func stop() {
        lock.lock(); let running = process; if running != nil { interruptRequested = true }; lock.unlock()
        guard let running else { return }
        running.signalGroup(SIGINT)
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 8) { running.terminateGroup(grace: 3) }
    }

    private func runTurn(_ prompt: String) throws {
        lock.lock(); defer { lock.unlock() }
        guard process == nil else { throw ManagedSessionError(code: "busy", message: "The session is still working on a turn.") }
        let toolsets = HermesAdapter.toolsets(context.allowedTools)
        guard !toolsets.isEmpty else { throw ManagedSessionError(code: "tools_unenforceable", message: "Hermes can only be limited to whole Read, Edit, Write or Bash tools; allow at least one.") }
        // An earlier turn that never reported its session must not be followed by a silent new conversation.
        guard sessionId != nil || !turnStarted else { throw ManagedSessionError(code: "not_resumable", message: "Hermes never reported the session of the earlier turn.") }
        let arguments = ["chat", "-Q", "--query-file", "-", "--in", context.projectRoot, "-t", toolsets.joined(separator: ","), "--yolo", "--source", "tool"] + (sessionId.map { ["--resume", $0] } ?? [])
        interruptRequested = false; reply = []; stderrTail = ""
        process = try ManagedProcess(executable: executable, arguments: arguments, directory: context.projectRoot, environment: environment, input: Data((HermesAdapter.promptHeader + prompt).utf8),
                                     onLine: { [weak self] in self?.receive($0) }, onStderr: { [weak self] in self?.receiveStderr($0) }, onExit: { [weak self] in self?.finish($0) })
        turnStarted = true
    }

    private func receive(_ line: Data) {
        lock.lock(); reply.append(String(decoding: line, as: UTF8.self)); lock.unlock()
    }

    private func receiveStderr(_ line: Data) {
        let text = String(decoding: line, as: UTF8.self)
        lock.lock(); defer { lock.unlock() }
        if text.hasPrefix("session_id: ") {
            let id = String(text.dropFirst(12)).trimmingCharacters(in: .whitespaces)
            // It becomes an argument of the next turn, so it must look like an id and never like a flag.
            if id.range(of: "^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$", options: .regularExpression) != nil { sessionId = id }
        } else if !text.trimmingCharacters(in: .whitespaces).isEmpty { stderrTail = String((stderrTail + text + "\n").suffix(4000)) }
    }

    private func finish(_ exitCode: Int32) {
        lock.lock()
        let interrupted = interruptRequested, text = reply.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines), tail = stderrTail
        process = nil; lock.unlock()
        if !interrupted, exitCode != 0 { onEvent?("error", ["message": clipped(tail.isEmpty ? "Hermes exited with code \(exitCode)." : tail, 4000)]) }
        else if !text.isEmpty { onEvent?("message", ["role": "assistant", "text": clipped(text)]) }
        onEvent?("result", ["status": interrupted ? "interrupted" : exitCode == 0 ? "completed" : "failed", "text": clipped(text), "exitCode": Int(exitCode)])
    }
}
