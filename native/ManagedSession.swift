import Foundation

/// What a harness can do; reported to control clients with each session.
struct HarnessCapabilities {
    let supportsResume: Bool
    let supportsInterrupt: Bool
    let supportsInteractiveApproval: Bool
    let supportsStructuredUsage: Bool
    let supportsAttachments: Bool
    var dictionary: [String: Bool] {
        ["supportsResume": supportsResume, "supportsInterrupt": supportsInterrupt, "supportsInteractiveApproval": supportsInteractiveApproval, "supportsStructuredUsage": supportsStructuredUsage, "supportsAttachments": supportsAttachments]
    }
}

/// One managed harness conversation, driven without a terminal.
///
/// Events go through `onEvent(type, data)`, which may be called from any thread. `type` is one of
/// `message`, `tool`, `command_output`, `usage_limits` (Claude Code's account windows), `result` or `error`. Every turn started by `start` or `send`
/// ends with exactly one `result` event whose `data["status"]` is `completed`, `failed` or
/// `interrupted`; it is emitted from the provider's own final turn state or from the process exit code,
/// never inferred from silence. `interrupt()` returns at once; its `result` with status `interrupted` is
/// emitted only after the harness process has exited.
protocol HarnessAdapter: AnyObject {
    /// The provider's own conversation id (Claude, Vibe or Hermes session id, Codex thread id, Pi session); nil until known.
    var providerSessionId: String? { get }
    var capabilities: HarnessCapabilities { get }
    var onEvent: ((_ type: String, _ data: [String: Any]) -> Void)? { get set }
    func start(prompt: String) throws
    func send(prompt: String) throws
    func interrupt()
    /// Reattaches to an existing provider conversation; the next `send` continues it.
    func resume(providerSessionId: String) throws
    func close()
    /// The harness process running now, if any; its pid is also its process group id.
    var runningProcess: ManagedProcess? { get }
}

struct HarnessContext {
    let jobId: String
    let projectRoot: String
    let allowedTools: [String]
    /// Set when the session continues an existing provider conversation.
    let providerSessionId: String?
    /// The profile whose executable and environment the harness runs with; nil runs the default ones.
    var profile: ManagedProfile? = nil
}

/// A harness profile as managed sessions use it. `harness` is the profile's own name for it: "claude", "codex" or "perplexity".
struct ManagedProfile {
    let id: String
    let name: String
    let harness: String
    let executable: String
    let configRoot: String
    var defaultProfile = false
    var enabled = true
    func environment(_ base: [String: String]) -> [String: String] { profileEnvironment(base, id: id, harness: harness, configRoot: configRoot, defaultProfile: defaultProfile) }
}

/// The profile harness behind each managed harness; pi, vibe and hermes have no profiles.
let managedProfileHarness = ["claude-code": "claude", "codex": "codex", "perplexity": "perplexity"]

/// The environment a harness starts with under a profile, for interactive and managed sessions alike.
func profileEnvironment(_ base: [String: String], id: String, harness: String, configRoot: String, defaultProfile: Bool) -> [String: String] {
    var env = base
    // Authentication overrides from the parent terminal must not cross profiles.
    for key in Array(env.keys) where key.hasPrefix("ANTHROPIC_") || key.hasPrefix("CLAUDE_CODE_") || key.hasPrefix("OPENAI_") || ["CLAUDECODE", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "PPLX_HOME", "PERPLEXITY_CLI_CONFIG"].contains(key) { env.removeValue(forKey: key) }
    if harness == "claude", !defaultProfile { env["CLAUDE_CONFIG_DIR"] = configRoot }
    if harness == "codex" { env["CODEX_HOME"] = configRoot }
    // Perplexity keeps a profile's sign-in, settings and transcripts under PPLX_HOME/.perplexity.
    if harness == "perplexity", !defaultProfile { env["PPLX_HOME"] = configRoot }
    env["AGENT_ISLANDS_PROFILE"] = id
    return env
}

/// The enabled and disabled profiles, written on the main thread and read on the control queue.
final class ManagedProfileBox {
    private let lock = NSLock()
    private var profiles: [ManagedProfile] = []
    func set(_ value: [ManagedProfile]) { lock.lock(); profiles = value; lock.unlock() }
    func get() -> [ManagedProfile] { lock.lock(); defer { lock.unlock() }; return profiles }
}

struct HarnessRegistration {
    let isAvailable: () -> Bool
    let make: (HarnessContext) -> HarnessAdapter
}

let managedHarnessNames = ["claude-code", "codex", "pi", "vibe", "hermes", "perplexity"]

/// The managed harnesses this build can run. `binary` resolves an executable name to a path or nil;
/// `environment` is the environment harness processes start with.
/// Integration point: the codex, pi, vibe and hermes registrations are added here; a harness absent from this
/// dictionary is reported as "missing" and rejected with harness_unavailable.
func managedHarnessRegistry(binary: @escaping (String) -> String?, environment: @escaping () -> [String: String]) -> [String: HarnessRegistration] {
    [
        "claude-code": HarnessRegistration(isAvailable: { binary("claude") != nil }, make: { context in ClaudeCodeAdapter(context: context, executable: context.profile?.executable ?? binary("claude") ?? "claude", environment: context.profile?.environment(environment()) ?? environment()) }),
        "codex": HarnessRegistration(isAvailable: { binary("codex") != nil }, make: { context in CodexAdapter(context: context, executable: context.profile?.executable ?? binary("codex") ?? "codex", environment: context.profile?.environment(environment()) ?? environment()) }),
        "pi": HarnessRegistration(isAvailable: { binary("pi") != nil }, make: { context in PiAdapter(context: context, executable: binary("pi") ?? "pi", environment: environment()) }),
        "perplexity": HarnessRegistration(isAvailable: { binary("perplexity") != nil }, make: { context in
            let env = environment()
            return PerplexityAdapter(context: context, executable: context.profile?.executable ?? binary("perplexity") ?? "perplexity", environment: context.profile?.environment(env) ?? env)
        }),
        "vibe": HarnessRegistration(isAvailable: { binary("vibe") != nil }, make: { context in VibeAdapter(context: context, executable: binary("vibe") ?? "vibe", environment: environment()) }),
        "hermes": HarnessRegistration(isAvailable: { binary("hermes") != nil }, make: { context in HermesAdapter(context: context, executable: binary("hermes") ?? "hermes", environment: environment()) }),
    ]
}

struct ManagedSessionError: Error {
    let code: String
    let message: String
}

func clipped(_ text: String, _ limit: Int = 16_000) -> String { text.count > limit ? String(text.prefix(limit)) : text }

/// When a process started, from the kernel; nil when no process has this pid. Together with the pid it names one process,
/// so a recorded harness is never confused with an unrelated process that later reused its pid.
func processStartTime(_ pid: pid_t) -> Double? {
    var info = kinfo_proc(), size = MemoryLayout<kinfo_proc>.stride, mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    guard pid > 0, sysctl(&mib, 4, &info, &size, nil, 0) == 0, size > 0, info.kp_proc.p_pid == pid else { return nil }
    let started = info.kp_proc.p_un.__p_starttime
    return Double(started.tv_sec) + Double(started.tv_usec) / 1_000_000
}

/// A child process in its own process group, so an interrupt reaches everything it started.
/// `onExit` runs once, after stdout and stderr are drained and the process has been reaped.
/// With `keepInputOpen`, stdin stays open after `input` for `writeInput`, as long-lived JSON-RPC harnesses need.
final class ManagedProcess {
    let pid: pid_t
    private let lock = NSLock()
    private var exited = false
    private let inputQueue = DispatchQueue(label: "studio.agentislands.managed-input")
    private var inputDescriptor: Int32 = -1

    init(executable: String, arguments: [String], directory: String, environment: [String: String], input: Data, keepInputOpen: Bool = false, onLine: @escaping (Data) -> Void, onStderr: @escaping (Data) -> Void, onExit: @escaping (Int32) -> Void) throws {
        var stdin: [Int32] = [0, 0], stdout: [Int32] = [0, 0], stderr: [Int32] = [0, 0]
        guard pipe(&stdin) == 0 else { throw ManagedSessionError(code: "internal", message: "The harness could not be started.") }
        guard pipe(&stdout) == 0 else { close(stdin[0]); close(stdin[1]); throw ManagedSessionError(code: "internal", message: "The harness could not be started.") }
        guard pipe(&stderr) == 0 else { [stdin, stdout].joined().forEach { close($0) }; throw ManagedSessionError(code: "internal", message: "The harness could not be started.") }
        // Close-on-exec at once, so no process the app starts by other means inherits a harness pipe.
        for fd in stdin + stdout + stderr { _ = fcntl(fd, F_SETFD, FD_CLOEXEC) }
        var actions: posix_spawn_file_actions_t?
        var attributes: posix_spawnattr_t?
        posix_spawn_file_actions_init(&actions); posix_spawnattr_init(&attributes)
        defer { posix_spawn_file_actions_destroy(&actions); posix_spawnattr_destroy(&attributes) }
        posix_spawn_file_actions_adddup2(&actions, stdin[0], 0)
        posix_spawn_file_actions_adddup2(&actions, stdout[1], 1)
        posix_spawn_file_actions_adddup2(&actions, stderr[1], 2)
        posix_spawn_file_actions_addchdir_np(&actions, directory)
        // CLOEXEC_DEFAULT: the child gets only the three descriptors above, never the control socket.
        posix_spawnattr_setflags(&attributes, Int16(POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_CLOEXEC_DEFAULT))
        posix_spawnattr_setpgroup(&attributes, 0)
        var defaults = sigset_t(), mask = sigset_t()
        sigemptyset(&defaults); sigemptyset(&mask)
        for signal in [SIGPIPE, SIGINT, SIGTERM] { sigaddset(&defaults, signal) }
        posix_spawnattr_setsigdefault(&attributes, &defaults); posix_spawnattr_setsigmask(&attributes, &mask)
        let argv = ([executable] + arguments).map { strdup($0) } + [nil]
        let envp = environment.map { strdup($0.key + "=" + $0.value) } + [nil]
        defer { (argv + envp).forEach { free($0) } }
        var child: pid_t = 0
        let status = posix_spawn(&child, executable, &actions, &attributes, argv, envp)
        [stdin[0], stdout[1], stderr[1]].forEach { close($0) }
        guard status == 0 else {
            [stdin[1], stdout[0], stderr[0]].forEach { close($0) }
            throw ManagedSessionError(code: "harness_unavailable", message: "The harness executable could not be started.")
        }
        pid = child
        let group = DispatchGroup(), writer = stdin[1], out = stdout[0], err = stderr[0]
        var exitCode: Int32 = 0
        // A harness that dies mid-write must surface as its exit code, not as SIGPIPE in the app.
        _ = fcntl(writer, F_SETNOSIGPIPE, 1)
        inputDescriptor = writer
        writeInput(input)
        if !keepInputOpen { closeInput() }
        for (fd, handler) in [(out, onLine), (err, onStderr)] {
            group.enter()
            DispatchQueue.global(qos: .utility).async { ManagedProcess.readLines(fd, handler); group.leave() }
        }
        group.enter()
        DispatchQueue.global(qos: .utility).async { [child] in
            var raw: Int32 = 0
            while waitpid(child, &raw, 0) < 0 && errno == EINTR {}
            exitCode = raw & 0x7f == 0 ? (raw >> 8) & 0xff : 128 + (raw & 0x7f)
            group.leave()
        }
        group.notify(queue: .global(qos: .utility)) { [weak self] in
            self?.lock.lock(); self?.exited = true; self?.lock.unlock()
            self?.closeInput()
            onExit(exitCode)
        }
    }

    var isRunning: Bool { lock.lock(); defer { lock.unlock() }; return !exited }

    /// Queues bytes for the child's stdin, in order; dropped once stdin is closed.
    func writeInput(_ data: Data) {
        inputQueue.async { [self] in
            guard inputDescriptor >= 0 else { return }
            data.withUnsafeBytes { bytes in
                var offset = 0
                while offset < bytes.count {
                    let n = write(inputDescriptor, bytes.baseAddress! + offset, bytes.count - offset)
                    if n < 0 && errno == EINTR { continue }
                    if n <= 0 { break }
                    offset += n
                }
            }
        }
    }

    func closeInput() {
        inputQueue.async { [self] in
            if inputDescriptor >= 0 { close(inputDescriptor); inputDescriptor = -1 }
        }
    }

    /// Signals the whole process group the harness leads.
    func signalGroup(_ signal: Int32) { if isRunning { kill(-pid, signal) } }

    /// SIGTERM to the group, then SIGKILL `grace` seconds later if the harness has still not exited.
    func terminateGroup(grace: Double = 5) {
        signalGroup(SIGTERM)
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + grace) { [self] in signalGroup(SIGKILL) }
    }

    private static func readLines(_ fd: Int32, _ onLine: (Data) -> Void) {
        var buffer = Data(), chunk = [UInt8](repeating: 0, count: 65_536)
        while true {
            let n = read(fd, &chunk, chunk.count)
            if n < 0 && errno == EINTR { continue }
            if n <= 0 { break }
            buffer.append(chunk, count: n)
            while let newline = buffer.firstIndex(of: 10) {
                onLine(Data(buffer[buffer.startIndex..<newline]))
                buffer = Data(buffer[buffer.index(after: newline)...])
            }
        }
        if !buffer.isEmpty { onLine(buffer) }
        close(fd)
    }
}

/// Claude Code driven through `claude -p --output-format stream-json`, one process per turn.
final class ClaudeCodeAdapter: HarnessAdapter {
    let capabilities = HarnessCapabilities(supportsResume: true, supportsInterrupt: true, supportsInteractiveApproval: false, supportsStructuredUsage: true, supportsAttachments: false)
    var onEvent: ((String, [String: Any]) -> Void)?
    private let context: HarnessContext, executable: String, environment: [String: String]
    private let lock = NSLock()
    private var sessionId: String?
    private var conversationExists: Bool
    private var process: ManagedProcess?
    private var interruptRequested = false
    private var streamResult: [String: Any]?
    private var stderrTail = ""

    init(context: HarnessContext, executable: String, environment: [String: String]) {
        self.context = context; self.executable = executable; self.environment = environment
        sessionId = context.providerSessionId; conversationExists = context.providerSessionId != nil
    }

    var providerSessionId: String? { lock.lock(); defer { lock.unlock() }; return sessionId }
    var runningProcess: ManagedProcess? { lock.lock(); defer { lock.unlock() }; return process }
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
        let id = sessionId ?? UUID().uuidString.lowercased()
        // dontAsk denies every tool outside --allowedTools, whatever default mode the user's own settings choose.
        var arguments = ["-p", "--output-format", "stream-json", "--verbose"] + (conversationExists ? ["--resume", id] : ["--session-id", id]) + ["--permission-mode", "dontAsk"]
        if !context.allowedTools.isEmpty { arguments += ["--allowedTools"] + context.allowedTools }
        interruptRequested = false; streamResult = nil; stderrTail = ""
        // The prompt goes through stdin: --allowedTools takes every following argument.
        process = try ManagedProcess(executable: executable, arguments: arguments, directory: context.projectRoot, environment: environment, input: Data(prompt.utf8),
                                     onLine: { [weak self] in self?.receive($0) }, onStderr: { [weak self] in self?.receiveStderr($0) }, onExit: { [weak self] in self?.finish($0) })
        sessionId = id
    }

    private func receiveStderr(_ line: Data) {
        lock.lock(); stderrTail = String((stderrTail + String(decoding: line, as: UTF8.self) + "\n").suffix(4000)); lock.unlock()
    }

    private func receive(_ line: Data) {
        guard let event = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else { return }
        if event["session_id"] is String { lock.lock(); conversationExists = true; lock.unlock() }
        if event["type"] as? String == "result" {
            // Held until the process exits, so a finished turn never races the next send.
            lock.lock(); streamResult = event; lock.unlock(); return
        }
        for (type, data) in ClaudeCodeAdapter.normalized(event) { onEvent?(type, data) }
    }

    private func finish(_ exitCode: Int32) {
        lock.lock()
        let interrupted = interruptRequested, result = streamResult, tail = stderrTail
        process = nil; lock.unlock()
        var data: [String: Any] = ["exitCode": Int(exitCode)]
        if interrupted { data["status"] = "interrupted" }
        else if let result {
            data["status"] = result["is_error"] as? Bool == true ? "failed" : "completed"
            data["text"] = clipped(result["result"] as? String ?? "")
            for (key, target) in [("usage", "usage"), ("total_cost_usd", "costUsd"), ("duration_ms", "durationMs"), ("num_turns", "turns")] { if let value = result[key] { data[target] = value } }
        } else {
            data["status"] = exitCode == 0 ? "completed" : "failed"
            if exitCode != 0 { onEvent?("error", ["message": clipped(tail.isEmpty ? "The harness exited with code \(exitCode)." : tail, 4000)]) }
        }
        onEvent?("result", data)
    }

    static func normalized(_ event: [String: Any]) -> [(String, [String: Any])] {
        let content = (event["message"] as? [String: Any])?["content"] as? [[String: Any]] ?? []
        switch event["type"] as? String {
        case "assistant":
            return content.compactMap { item in
                switch item["type"] as? String {
                case "text": return ("message", ["role": "assistant", "text": clipped(item["text"] as? String ?? "")])
                case "tool_use": return ("tool", ["name": item["name"] as? String ?? "", "id": item["id"] as? String ?? "", "input": item["input"] ?? [:]])
                default: return nil
                }
            }
        case "user":
            return content.filter { $0["type"] as? String == "tool_result" }.map { item in
                let output = item["content"] as? String ?? ((item["content"] as? [[String: Any]])?.compactMap { $0["text"] as? String }.joined(separator: "\n") ?? "")
                return ("command_output", ["toolUseId": item["tool_use_id"] as? String ?? "", "text": clipped(output), "isError": item["is_error"] as? Bool ?? false])
            }
        case "rate_limit_event":
            // The subscription windows the account has used, as Claude Code reports them on every turn.
            guard let windows = (event["rate_limit_info"] as? [String: Any])?["unifiedWindows"] as? [String: Any], !windows.isEmpty else { return [] }
            return [("usage_limits", ["windows": windows])]
        default: return []
        }
    }
}
